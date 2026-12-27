export type QuotaLevel = 'ok' | 'warn' | 'danger';

export function formatQuotaPercent(fraction: number): string {
  const pct = Math.min(100, Math.max(0, fraction * 100));
  if (pct >= 99.95) return '100%';
  if (pct <= 0.05 && pct > 0) return '<0.1%';
  return `${pct.toFixed(1).replace(/\.0$/, '')}%`;
}

export function quotaLevel(fraction: number): QuotaLevel {
  if (fraction < 0.15) return 'danger';
  if (fraction < 0.3) return 'warn';
  return 'ok';
}

export function formatResetCountdown(
  resetTime: string | undefined,
  nowMs = Date.now(),
): string | undefined {
  if (!resetTime) return undefined;
  const targetMs = Date.parse(resetTime);
  if (!Number.isFinite(targetMs)) return undefined;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 'Resets soon';
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `Resets in ${days}d ${hours}h`;
  if (hours > 0) return `Resets in ${hours}h ${minutes}m`;
  return `Resets in ${Math.max(1, minutes)}m`;
}

export function formatResetClock(
  resetTime: string | undefined,
  nowMs = Date.now(),
): string | undefined {
  if (!resetTime) return undefined;
  const targetMs = Date.parse(resetTime);
  if (!Number.isFinite(targetMs)) return undefined;
  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();

  try {
    if (sameDay) {
      return new Intl.DateTimeFormat(undefined, {
        hour: 'numeric',
        minute: '2-digit',
      }).format(target);
    }
    const diffDays = (targetMs - nowMs) / (24 * 60 * 60 * 1000);
    if (diffDays > -1 && diffDays < 7) {
      return new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(target);
    }
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(target);
  } catch {
    return undefined;
  }
}

export function formatQuotaUpdatedAgo(
  fetchedAt: string | undefined,
  nowMs = Date.now(),
): string | undefined {
  if (!fetchedAt) return undefined;
  const parsed = Date.parse(fetchedAt);
  if (!Number.isFinite(parsed)) return undefined;
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 45) return 'Updated just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `Updated ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return `Updated ${hours}h ago`;
}
