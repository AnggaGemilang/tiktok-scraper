export type SearchStatus =
  | 'queued'
  | 'phase1_running'
  | 'phase1_done'
  | 'done'
  | 'failed';

export type JobStatus = 'pending' | 'processing' | 'done' | 'failed' | 'skipped';
export type JobType = 'copy' | 'drain';
export type WorkerRole = 'idle' | 'phase1' | 'phase2';
export type WorkerStatus = 'active' | 'cooldown' | 'banned' | 'disabled';

export interface BatchRow {
  id: number;
  label: string;
  description: string | null;
  created_at: Date;
}

export interface SearchRow {
  id: number;
  batch_id: number;
  query: string;
  whitelist: string[];
  start_date: string | null;
  end_date: string | null;
  status: SearchStatus;
  phase1_worker_id: string | null;
  assigned_worker_id: string | null;
  error_message: string | null;
  schedule_id: number | null;
  exclude_keywords: string[];
  created_at: Date;
  updated_at: Date;
}

export interface SearchScheduleRow {
  id: number;
  batch_id: number;
  query: string;
  whitelist: string[];
  interval_days: number;
  times_of_day: string[];
  exclude_keywords: string[];
  is_active: boolean;
  last_run_at: string;
  next_run_at: string;
  created_at: Date;
  updated_at: Date;
}

export interface JobRow {
  id: number;
  search_id: number;
  video_id: string;
  video_url: string;
  comment_count: number;
  job_type: JobType;
  status: JobStatus;
  worker_id: string | null;
  claimed_at: Date | null;
  retry_count: number;
  priority: number;
  video_payload: VideoPayload | null;
  result_payload: unknown | null;
  last_error: string | null;
  created_at: Date;
  done_at: Date | null;
}

export interface VideoPayloadStats {
  diggCount: number;
  shareCount: number;
  playCount: number;
  collectCount: number;
}

export interface VideoPayload {
  id: string;
  author: { uniqueId: string; nickname: string };
  desc: string;
  createTime: string;
  scrapedAt: string;
  permalink?: string;
  stats?: VideoPayloadStats;
  hashtags?: string[];
}

export interface WorkerAccountRow {
  id: number;
  worker_key: string;
  tiktok_account: string | null;
  proxy_url: string | null;
  session_path: string;
  status: WorkerStatus;
  worker_role: WorkerRole;
  session_ready: boolean;
  last_login_at: Date | null;
  last_seen_at: Date | null;
  proxy_session_started_at: Date | null;
  stopped_at: Date | null;
  notes: string | null;
  created_at: Date;
}
