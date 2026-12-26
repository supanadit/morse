import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  type OnInit,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { DirectoryEntry, DirectoryListing } from '@morse/protocol';
import {
  Subject,
  catchError,
  debounceTime,
  distinctUntilChanged,
  filter,
  from,
  map,
  merge,
  of,
  switchMap,
} from 'rxjs';
import { EngineApiService } from '../../services/engine-api.service';

export interface ProjectPickerOption {
  name: string;
  path: string;
  sessionCount: number;
}

@Component({
  selector: 'app-project-picker',
  standalone: true,
  templateUrl: './project-picker.html',
  styleUrl: './project-picker.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:keydown)': 'onWindowKeydown($event)',
  },
})
export class ProjectPicker implements OnInit {
  private readonly api = inject(EngineApiService);

  readonly projects = input<ProjectPickerOption[]>([]);
  readonly initialPath = input<string | undefined>(undefined);

  readonly chooseDirectory = output<string>();
  readonly dismiss = output<void>();

  private readonly searchRef =
    viewChild<ElementRef<HTMLInputElement>>('searchInput');
  private readonly pathInputRef =
    viewChild<ElementRef<HTMLInputElement>>('pathInput');

  protected readonly mode = signal<'projects' | 'browse'>('projects');
  protected readonly projectQuery = signal('');
  protected readonly activeIndex = signal(0);

  protected readonly loading = signal(false);
  protected readonly error = signal<string | undefined>(undefined);
  protected readonly path = signal('');
  protected readonly draftPath = signal('');
  protected readonly parent = signal<string | undefined>(undefined);
  protected readonly directories = signal<DirectoryEntry[]>([]);
  protected readonly roots = signal<DirectoryEntry[]>([]);
  protected readonly isGitRepo = signal(false);

  protected readonly hasProjects = computed(() => this.projects().length > 0);
  protected readonly matchedProjects = computed(() => {
    const needle = this.projectQuery().trim().toLowerCase();
    const list = this.projects();
    if (!needle) {
      return list;
    }
    return list.filter((project) =>
      `${project.name} ${project.path}`.toLowerCase().includes(needle),
    );
  });
  protected readonly canConfirm = computed(
    () => this.path().length > 0 && !this.loading() && !this.error(),
  );

  private readonly browse$ = new Subject<{ path?: string; live: boolean }>();
  private readonly typedPath$ = new Subject<string>();

  constructor() {
    merge(
      this.browse$,
      this.typedPath$.pipe(
        map((raw) => raw.trim()),
        debounceTime(180),
        distinctUntilChanged(),
        filter((target) => target.length > 0 && target !== this.path()),
        map((target) => ({ path: target, live: true })),
      ),
    )
      .pipe(
        switchMap(({ path, live }) =>
          from(this.api.browseDirectories(path)).pipe(
            map((listing) => ({ listing, live })),
            catchError(() => of({ listing: undefined, live })),
          ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe(({ listing, live }) => {
        this.applyListing(listing, live);
      });
  }

  ngOnInit(): void {
    if (this.hasProjects()) {
      this.mode.set('projects');
    } else {
      this.mode.set('browse');
      this.load(this.initialPath());
    }
    setTimeout(() => this.focusField(), 0);
  }

  protected onWindowKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.leave();
    }
  }

  protected go(path?: string): void {
    const target = path?.trim();
    this.load(target && target.length > 0 ? target : undefined);
  }

  protected onPathInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.draftPath.set(value);
    if (value.trim() !== this.path()) {
      this.error.set(undefined);
    }
    this.typedPath$.next(value);
  }

  protected onProjectQuery(event: Event): void {
    this.projectQuery.set((event.target as HTMLInputElement).value);
    this.activeIndex.set(0);
  }

  protected onSearchKeydown(event: KeyboardEvent): void {
    const rows = this.matchedProjects();
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        this.activeIndex.update((i) =>
          Math.min(i + 1, Math.max(0, rows.length - 1)),
        );
        return;
      case 'ArrowUp':
        event.preventDefault();
        this.activeIndex.update((i) => Math.max(0, i - 1));
        return;
      case 'Enter': {
        const chosen = rows[this.activeIndex()] ?? rows[0];
        if (!chosen) return;
        event.preventDefault();
        this.chooseProject(chosen.path);
        return;
      }
      default:
        return;
    }
  }

  protected chooseProject(path: string): void {
    if (!path) return;
    this.chooseDirectory.emit(path);
  }

  protected browseForFolder(): void {
    this.mode.set('browse');
    if (this.path().length === 0) {
      this.load(this.initialPath());
    }
    setTimeout(() => this.focusField(), 0);
  }

  protected backToProjects(): void {
    this.mode.set('projects');
    this.projectQuery.set('');
    this.activeIndex.set(0);
    setTimeout(() => this.focusField(), 0);
  }

  protected confirm(): void {
    if (!this.canConfirm()) return;
    this.chooseDirectory.emit(this.path());
  }

  protected close(): void {
    this.dismiss.emit();
  }

  protected leave(): void {
    if (this.mode() === 'browse' && this.hasProjects()) {
      this.backToProjects();
      return;
    }
    this.close();
  }

  private focusField(): void {
    if (this.mode() === 'projects') {
      this.searchRef()?.nativeElement.focus();
      return;
    }
    this.pathInputRef()?.nativeElement.focus();
  }

  private load(path?: string): void {
    this.loading.set(true);
    this.error.set(undefined);
    this.browse$.next({ path: path?.trim() || undefined, live: false });
  }

  private applyListing(
    listing: DirectoryListing | undefined,
    live: boolean,
  ): void {
    this.loading.set(false);
    if (!listing || typeof listing.path !== 'string') {
      this.error.set('That folder could not be read.');
      if (live) {
        this.directories.set([]);
        this.parent.set(undefined);
        this.isGitRepo.set(false);
      }
      return;
    }
    this.error.set(undefined);
    this.path.set(listing.path);
    if (!live) {
      this.draftPath.set(listing.path);
    }
    this.parent.set(listing.parent);
    this.directories.set(listing.directories ?? []);
    this.roots.set(listing.roots ?? []);
    this.isGitRepo.set(listing.isGitRepo === true);
  }
}
