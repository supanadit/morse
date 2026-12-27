import type { SessionUsage } from '@morse/protocol';

export interface ThroughputSample {
  at: number;
  chars: number;
}

export function formatWorkingElapsed(
  startedAt: number | undefined,
  nowMs: number = Date.now(),
): string {
  if (startedAt === undefined) return '0.0s';
  const ms = Math.max(0, nowMs - startedAt);
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

export function computeThroughputSample(
  samples: ThroughputSample[],
  nowMs: number,
  outputChars: number,
  windowMs = 2000,
  minElapsedMs = 500,
): number | undefined {
  samples.push({ at: nowMs, chars: outputChars });
  while (samples.length > 0) {
    const oldest = samples[0];
    if (!oldest || nowMs - oldest.at <= windowMs) {
      break;
    }
    samples.shift();
  }
  const first = samples[0];
  if (!first) return undefined;
  const elapsed = nowMs - first.at;
  if (elapsed < minElapsedMs) return undefined;
  const tokens = (outputChars - first.chars) / 4;
  return Math.max(0, Math.round((tokens / elapsed) * 10_000) / 10);
}

export function formatSpeedSummary(
  usage: SessionUsage | undefined,
): string | null {
  if (!usage) return null;
  const rate = usage.speed?.lastTokensPerSecond ?? usage.speed?.avgTokensPerSecond;
  const parts: string[] = [];
  if (usage.outputTokens && usage.outputTokens > 0) {
    parts.push(`↓${Math.round(usage.outputTokens)}`);
  }
  if (rate !== undefined && Number.isFinite(rate) && rate > 0) {
    const formatted = rate >= 100 ? `${Math.round(rate)}` : rate.toFixed(1);
    parts.push(`${formatted} t/s`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}
