import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import type { FileIconKind } from '../../utils/file-tree';

/**
 * Crisp 16×16 vector icons distinguishing folders (closed/open) and common file
 * types (.ts, .js, .json, .html, .css, .md, .pdf, images, shell, config, sql,
 * lockfiles, git dotfiles, docker, archives, source code, generic files).
 */
@Component({
  selector: 'app-file-icon',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <svg
      class="fi-svg"
      [attr.data-kind]="kind()"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      @switch (kind()) {
        @case ('folder') {
          <path
            d="M1.75 4.25A1.25 1.25 0 0 1 3 3h3.15c.35 0 .68.15.92.42L8 4.5h5A1.25 1.25 0 0 1 14.25 5.75v6A1.25 1.25 0 0 1 13 13H3a1.25 1.25 0 0 1-1.25-1.25v-7.5Z"
            fill="currentColor"
            fill-opacity="0.22"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
        }
        @case ('folder-open') {
          <path
            d="M1.75 4.25A1.25 1.25 0 0 1 3 3h3.15c.35 0 .68.15.92.42L8 4.5h4.75A1.25 1.25 0 0 1 14 5.75V7H4.1a1.25 1.25 0 0 0-1.18.84L1.75 11.2v-6.95Z"
            fill="currentColor"
            fill-opacity="0.16"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
          <path
            d="M2.1 12.6 3.55 7.75A1 1 0 0 1 4.5 7h9.7a.75.75 0 0 1 .72.96l-1.25 4.2a1.15 1.15 0 0 1-1.1.84H2.8a.72.72 0 0 1-.7-.4Z"
            fill="currentColor"
            fill-opacity="0.3"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
        }
        @case ('ts') {
          <rect
            x="2"
            y="2"
            width="12"
            height="12"
            rx="2.2"
            fill="currentColor"
            fill-opacity="0.18"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path
            d="M4.2 6.2h3.4M5.9 6.2v4.6M11.6 6.8c-.35-.45-.9-.65-1.45-.65-.8 0-1.35.42-1.35 1.05 0 .65.5.9 1.35 1.1.85.2 1.4.48 1.4 1.22 0 .78-.65 1.28-1.55 1.28-.68 0-1.25-.25-1.6-.7"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        }
        @case ('js') {
          <rect
            x="2"
            y="2"
            width="12"
            height="12"
            rx="2.2"
            fill="currentColor"
            fill-opacity="0.18"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path
            d="M6.8 6.2v3.35c0 .8-.45 1.25-1.15 1.25-.48 0-.85-.2-1.1-.55M11.6 6.8c-.35-.45-.9-.65-1.45-.65-.8 0-1.35.42-1.35 1.05 0 .65.5.9 1.35 1.1.85.2 1.4.48 1.4 1.22 0 .78-.65 1.28-1.55 1.28-.68 0-1.25-.25-1.6-.7"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        }
        @case ('json') {
          <path
            d="M5.75 3C4.6 3 4.25 3.65 4.25 4.6v1.85c0 .7-.45 1.2-1.15 1.55.7.35 1.15.85 1.15 1.55V11.4c0 .95.35 1.6 1.5 1.6M10.25 3c1.15 0 1.5.65 1.5 1.6v1.85c0 .7.45 1.2 1.15 1.55-.7.35-1.15.85-1.15 1.55V11.4c0 .95-.35 1.6-1.5 1.6"
            stroke="currentColor"
            stroke-width="1.35"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <circle cx="8" cy="8" r="1" fill="currentColor" />
        }
        @case ('html') {
          <path
            d="M5.5 4.5 2.25 8 5.5 11.5M10.5 4.5 13.75 8 10.5 11.5M8.9 3.75 7.1 12.25"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        }
        @case ('css') {
          <path
            d="M6.3 3 4.7 13M11.3 3 9.7 13M3.2 6.2h9.9M2.6 9.8h9.9"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linecap="round"
          />
        }
        @case ('markdown') {
          <rect
            x="2"
            y="3"
            width="12"
            height="10"
            rx="1.6"
            fill="currentColor"
            fill-opacity="0.14"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path
            d="M4.25 10.25V5.75L6.25 8.1l2-2.35v4.5M11.25 5.75v4.4M9.9 8.85l1.35 1.4 1.35-1.4"
            stroke="currentColor"
            stroke-width="1.15"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        }
        @case ('pdf') {
          <path
            d="M3.25 2.25h6.1L12.75 5.6v8.15a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z"
            fill="currentColor"
            fill-opacity="0.16"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
          <path
            d="M9.25 2.4v3.35h3.35"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
          <rect x="4.5" y="8.25" width="7" height="3.6" rx="0.8" fill="currentColor" />
        }
        @case ('image') {
          <rect
            x="2"
            y="2.75"
            width="12"
            height="10.5"
            rx="1.6"
            fill="currentColor"
            fill-opacity="0.14"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <circle cx="5.6" cy="6.1" r="1.1" fill="currentColor" />
          <path
            d="M2.6 11.7 6 8.3l2.3 2.25 2.15-2.1 2.95 3.25"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        }
        @case ('shell') {
          <rect
            x="2"
            y="2.75"
            width="12"
            height="10.5"
            rx="1.6"
            fill="currentColor"
            fill-opacity="0.14"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path
            d="M4.75 6 7 8 4.75 10M8.25 10h3"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        }
        @case ('yaml') {
          <path
            d="M3 4.5h10M3 8h10M3 11.5h10"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
          />
          <circle cx="6" cy="4.5" r="1.4" fill="var(--surface-sidebar)" stroke="currentColor" stroke-width="1.2" />
          <circle cx="10.5" cy="8" r="1.4" fill="var(--surface-sidebar)" stroke="currentColor" stroke-width="1.2" />
          <circle cx="6.5" cy="11.5" r="1.4" fill="var(--surface-sidebar)" stroke="currentColor" stroke-width="1.2" />
        }
        @case ('sql') {
          <ellipse
            cx="8"
            cy="4.25"
            rx="4.75"
            ry="1.85"
            fill="currentColor"
            fill-opacity="0.18"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path
            d="M3.25 4.25v7.5c0 1.02 2.13 1.85 4.75 1.85s4.75-.83 4.75-1.85v-7.5"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path
            d="M3.25 8c0 1.02 2.13 1.85 4.75 1.85s4.75-.83 4.75-1.85"
            stroke="currentColor"
            stroke-width="1.2"
          />
        }
        @case ('lock') {
          <rect
            x="3.25"
            y="7.25"
            width="9.5"
            height="6.5"
            rx="1.5"
            fill="currentColor"
            fill-opacity="0.16"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path
            d="M5.5 7.25V5.2a2.5 2.5 0 0 1 5 0v2.05"
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linecap="round"
          />
          <circle cx="8" cy="10.5" r="1" fill="currentColor" />
        }
        @case ('git') {
          <circle cx="5" cy="4.25" r="1.5" stroke="currentColor" stroke-width="1.25" />
          <circle cx="5" cy="11.75" r="1.5" stroke="currentColor" stroke-width="1.25" />
          <circle cx="11.25" cy="6.25" r="1.5" stroke="currentColor" stroke-width="1.25" />
          <path
            d="M5 5.75v4.5M11.25 7.75c0 2-1.4 3.25-4.75 3.75"
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linecap="round"
          />
        }
        @case ('docker') {
          <path
            d="M2.25 9.25h11.5c-.35 2.35-2.2 3.75-5.25 3.75-3.45 0-5.75-1.2-6.25-3.75Z"
            fill="currentColor"
            fill-opacity="0.2"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
          <rect x="4" y="6.2" width="2.2" height="2" rx="0.3" fill="currentColor" />
          <rect x="6.9" y="6.2" width="2.2" height="2" rx="0.3" fill="currentColor" />
          <rect x="9.8" y="6.2" width="2.2" height="2" rx="0.3" fill="currentColor" />
          <rect x="6.9" y="3.6" width="2.2" height="2" rx="0.3" fill="currentColor" />
        }
        @case ('archive') {
          <rect
            x="2.5"
            y="2.75"
            width="11"
            height="10.5"
            rx="1.6"
            fill="currentColor"
            fill-opacity="0.16"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path
            d="M8 3.25v9.5M6.7 5h1.3M8 6.8h1.3M6.7 8.6h1.3M8 10.4h1.3"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
          />
        }
        @case ('code') {
          <path
            d="M3.25 2.25h6.1L12.75 5.6v8.15a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z"
            fill="currentColor"
            fill-opacity="0.12"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
          <path
            d="M6.4 7.75 4.8 9.25l1.6 1.5M9.6 7.75l1.6 1.5-1.6 1.5"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        }
        @default {
          <path
            d="M3.25 2.25h6.1L12.75 5.6v8.15a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z"
            fill="currentColor"
            fill-opacity="0.1"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
          <path
            d="M9.25 2.4v3.35h3.35M5.25 8.5h5.5M5.25 11h3.75"
            stroke="currentColor"
            stroke-width="1.15"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        }
      }
    </svg>
  `,
  styles: `
    :host {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      width: 15px;
      height: 15px;
    }

    .fi-svg {
      width: 15px;
      height: 15px;
      display: block;
      color: var(--text-muted);
    }

    .fi-svg[data-kind='folder'],
    .fi-svg[data-kind='folder-open'] {
      color: #e5b567;
    }

    .fi-svg[data-kind='ts'] {
      color: #3b82f6;
    }

    .fi-svg[data-kind='js'] {
      color: #eab308;
    }

    .fi-svg[data-kind='json'] {
      color: #f59e0b;
    }

    .fi-svg[data-kind='html'] {
      color: #f97316;
    }

    .fi-svg[data-kind='css'] {
      color: #38bdf8;
    }

    .fi-svg[data-kind='markdown'] {
      color: #a78bfa;
    }

    .fi-svg[data-kind='pdf'] {
      color: #ef4444;
    }

    .fi-svg[data-kind='image'] {
      color: #34d399;
    }

    .fi-svg[data-kind='shell'] {
      color: #4ade80;
    }

    .fi-svg[data-kind='yaml'] {
      color: #f472b6;
    }

    .fi-svg[data-kind='sql'] {
      color: #22d3ee;
    }

    .fi-svg[data-kind='lock'] {
      color: #9ca3af;
    }

    .fi-svg[data-kind='git'] {
      color: #fb923c;
    }

    .fi-svg[data-kind='docker'] {
      color: #0ea5e9;
    }

    .fi-svg[data-kind='archive'] {
      color: #d97706;
    }

    .fi-svg[data-kind='code'] {
      color: #60a5fa;
    }

    .fi-svg[data-kind='file'] {
      color: var(--text-muted);
    }
  `,
})
export class FileIcon {
  readonly kind = input.required<FileIconKind>();
}
