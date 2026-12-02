import { Injectable, Logger, Optional } from '@nestjs/common';
import { GoogleAuth } from 'google-auth-library';
import { ConfigService } from '../config/config.service';

export interface SchedulerJobStatus {
  jobId: string;
  jobName: string;
  exists: boolean;
  state: 'ENABLED' | 'PAUSED' | 'DISABLED' | 'NOT_FOUND' | 'UNAVAILABLE';
  schedule: string;
  timeZone: string;
  targetUrl: string;
  lastError?: string | null;
  checkedAt: string;
}

@Injectable()
export class CloudSchedulerService {
  private readonly logger = new Logger(CloudSchedulerService.name);
  public static readonly MONITOR_JOB_ID = 'liquidity-sweep-monitor';
  public static readonly MONITOR_SCHEDULE = '1-56/5 9-15 * * 1-5';
  public static readonly MONITOR_TIMEZONE = 'Asia/Kolkata';

  private authClient: GoogleAuth | null = null;

  constructor(@Optional() private readonly config?: ConfigService) {}

  getProjectId(): string {
    return (this.config?.firestoreProjectId || process.env.FIRESTORE_PROJECT_ID || 'dhan-trader-514002').trim();
  }

  getLocation(): string {
    return (this.config?.cloudRunRegion || process.env.CLOUD_RUN_REGION || 'asia-south1').trim();
  }

  getJobId(): string {
    return CloudSchedulerService.MONITOR_JOB_ID;
  }

  getJobName(): string {
    return `projects/${this.getProjectId()}/locations/${this.getLocation()}/jobs/${this.getJobId()}`;
  }

  getTargetUrl(): string {
    const base = (
      this.config?.webhookBaseUrl ||
      process.env.WEBHOOK_BASE_URL ||
      'https://dhan-trader-api-218680608145.asia-south1.run.app'
    )
      .trim()
      .replace(/\/+$/, '');
    return `${base}/api/liquidity-sweep/cron-check`;
  }

  /**
   * Acquire an OAuth2 access token from Cloud Run's runtime service account
   * (metadata server / ADC) without relying on local Firestore-only key files.
   */
  protected async getAccessToken(): Promise<string | null> {
    if (process.env.NODE_ENV === 'test') {
      return null;
    }

    // 1. Prefer Cloud Run / GCE metadata server directly when running on GCP
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      const metaRes = await fetch(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        {
          headers: { 'Metadata-Flavor': 'Google' },
          signal: controller.signal,
        },
      );
      clearTimeout(timeout);
      if (metaRes.ok) {
        const metaJson: any = await metaRes.json();
        if (metaJson?.access_token) {
          return String(metaJson.access_token);
        }
      }
    } catch {
      // Not on Cloud Run / metadata server unreachable; fall back to GoogleAuth ADC
    }

    // 2. Fallback to GoogleAuth Application Default Credentials
    try {
      if (!this.authClient) {
        this.authClient = new GoogleAuth({
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        });
      }
      const client = await this.authClient.getClient();
      const tokenResponse = await client.getAccessToken();
      return tokenResponse?.token || null;
    } catch (err: any) {
      this.logger.warn(`Cloud Scheduler OAuth token unavailable: ${err.message}`);
      return null;
    }
  }

  protected async callSchedulerApi(
    pathSuffix: string,
    options: { method?: string; body?: any } = {},
  ): Promise<{ ok: boolean; status: number; data?: any; error?: string }> {
    const token = await this.getAccessToken();
    if (!token) {
      return {
        ok: false,
        status: 0,
        error: 'Cloud Scheduler credentials unavailable in current environment (expected on Cloud Run)',
      };
    }

    const url = `https://cloudscheduler.googleapis.com/v1/${pathSuffix.replace(/^\/+/, '')}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    try {
      const res = await fetch(url, {
        method: options.method || 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      clearTimeout(timeout);

      const text = await res.text();
      let data: any;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { raw: text };
      }

      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          data,
          error: data?.error?.message || `Cloud Scheduler API HTTP ${res.status}`,
        };
      }

      return { ok: true, status: res.status, data };
    } catch (err: any) {
      clearTimeout(timeout);
      return {
        ok: false,
        status: 0,
        error: err.message || 'Cloud Scheduler API request failed',
      };
    }
  }

  /**
   * Ensure the temporary 5-minute Cloud Scheduler job exists and is enabled.
   * Idempotent: treats HTTP 409 (already exists) as active and resumes if paused.
   */
  async ensureMonitorJobExists(): Promise<{
    success: boolean;
    created: boolean;
    alreadyExisted: boolean;
    jobName: string;
    error?: string;
  }> {
    const jobName = this.getJobName();
    if (process.env.NODE_ENV === 'test') {
      return { success: true, created: false, alreadyExisted: false, jobName };
    }

    const parent = `projects/${this.getProjectId()}/locations/${this.getLocation()}`;
    const targetUrl = this.getTargetUrl();
    const cronSecret = (this.config?.cronSecret || process.env.CRON_SECRET || '').trim();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (cronSecret) {
      headers['x-cron-secret'] = cronSecret;
    }

    const jobBody = {
      name: jobName,
      description:
        'Temporary 5-minute Yahoo Finance liquidity sweep monitor created by Dhan webhook; auto-deleted upon Telegram notification or at 15:00 IST.',
      schedule: CloudSchedulerService.MONITOR_SCHEDULE,
      timeZone: CloudSchedulerService.MONITOR_TIMEZONE,
      httpTarget: {
        uri: targetUrl,
        httpMethod: 'POST',
        headers,
        body: Buffer.from(JSON.stringify({ source: 'cloud-scheduler' })).toString('base64'),
      },
      retryConfig: {
        retryCount: 1,
      },
    };

    const createRes = await this.callSchedulerApi(`${parent}/jobs`, {
      method: 'POST',
      body: jobBody,
    });

    if (createRes.ok) {
      this.logger.log(`⏰ Created temporary Cloud Scheduler job: ${jobName} (${CloudSchedulerService.MONITOR_SCHEDULE})`);
      return { success: true, created: true, alreadyExisted: false, jobName };
    }

    if (createRes.status === 409) {
      // Job already exists — ensure it is enabled/patched with latest target and cron secret
      const patchRes = await this.callSchedulerApi(
        `${jobName}?updateMask=schedule,timeZone,httpTarget`,
        {
          method: 'PATCH',
          body: jobBody,
        },
      );
      if (patchRes.data?.state === 'PAUSED') {
        await this.callSchedulerApi(`${jobName}:resume`, { method: 'POST', body: {} });
      }
      this.logger.log(`⏰ Reused existing Cloud Scheduler job: ${jobName}`);
      return {
        success: patchRes.ok,
        created: false,
        alreadyExisted: true,
        jobName,
        error: patchRes.ok ? undefined : patchRes.error,
      };
    }

    this.logger.warn(`⚠️ Failed to create Cloud Scheduler job ${jobName}: ${createRes.error}`);
    return {
      success: false,
      created: false,
      alreadyExisted: false,
      jobName,
      error: createRes.error,
    };
  }

  /**
   * Delete the temporary Cloud Scheduler job via GCP API.
   * Idempotent: treats HTTP 404 (not found) as already deleted.
   */
  async deleteMonitorJob(): Promise<{
    success: boolean;
    deleted: boolean;
    alreadyDeleted: boolean;
    jobName: string;
    error?: string;
  }> {
    const jobName = this.getJobName();
    if (process.env.NODE_ENV === 'test') {
      return { success: true, deleted: true, alreadyDeleted: false, jobName };
    }

    const delRes = await this.callSchedulerApi(jobName, { method: 'DELETE' });
    if (delRes.ok) {
      this.logger.log(`🗑️ Deleted temporary Cloud Scheduler job: ${jobName}`);
      return { success: true, deleted: true, alreadyDeleted: false, jobName };
    }

    if (delRes.status === 404) {
      return { success: true, deleted: false, alreadyDeleted: true, jobName };
    }

    this.logger.warn(`⚠️ Failed to delete Cloud Scheduler job ${jobName}: ${delRes.error}`);
    return {
      success: false,
      deleted: false,
      alreadyDeleted: false,
      jobName,
      error: delRes.error,
    };
  }

  /**
   * Query live status of the temporary Cloud Scheduler job.
   */
  async getMonitorJobStatus(): Promise<SchedulerJobStatus> {
    const jobName = this.getJobName();
    const base: SchedulerJobStatus = {
      jobId: this.getJobId(),
      jobName,
      exists: false,
      state: 'NOT_FOUND',
      schedule: CloudSchedulerService.MONITOR_SCHEDULE,
      timeZone: CloudSchedulerService.MONITOR_TIMEZONE,
      targetUrl: this.getTargetUrl(),
      lastError: null,
      checkedAt: new Date().toISOString(),
    };

    if (process.env.NODE_ENV === 'test') {
      return base;
    }

    const res = await this.callSchedulerApi(jobName, { method: 'GET' });
    if (res.ok && res.data) {
      return {
        ...base,
        exists: true,
        state: (res.data.state || 'ENABLED') as SchedulerJobStatus['state'],
        schedule: res.data.schedule || base.schedule,
        timeZone: res.data.timeZone || base.timeZone,
      };
    }

    if (res.status === 404) {
      return { ...base, exists: false, state: 'NOT_FOUND' };
    }

    return {
      ...base,
      exists: false,
      state: 'UNAVAILABLE',
      lastError: res.error || null,
    };
  }
}
