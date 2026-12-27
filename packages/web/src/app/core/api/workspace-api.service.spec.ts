import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { HostTransportService } from '@core/host/host-transport.service';
import { vi } from 'vitest';
import { WorkspaceApiService } from './workspace-api.service';

describe('WorkspaceApiService', () => {
  let api: WorkspaceApiService;
  let httpMock: HttpTestingController;
  let transport: { get: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    transport = {
      get: vi.fn().mockResolvedValue({ cwd: '/repo', files: [], truncated: false }),
    };
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: HostTransportService, useValue: transport },
      ],
    });
    api = TestBed.inject(WorkspaceApiService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('delegates listFiles through HostTransportService with optional fresh flag', async () => {
    await api.listFiles('/repo', true);
    expect(transport.get).toHaveBeenCalledTimes(1);
    const [url, method, payload, params] = transport.get.mock.calls[0]!;
    expect(url).toBe('/api/workspace/files');
    expect(method).toBe('workspace/files');
    expect(payload).toEqual({ cwd: '/repo', fresh: true });
    expect(params.get('cwd')).toBe('/repo');
    expect(params.get('fresh')).toBe('1');
  });

  it('requests directory listings and git log with optional query params', async () => {
    const dirPromise = api.listDir('/repo', 'src');
    const dirReq = httpMock.expectOne(
      (r) =>
        r.url === '/api/workspace/list-dir' &&
        r.params.get('cwd') === '/repo' &&
        r.params.get('path') === 'src',
    );
    dirReq.flush({ path: 'src', entries: [] });
    await dirPromise;

    const logPromise = api.gitLog('/repo', { ref: 'main', max: 20, skip: 5 });
    const logReq = httpMock.expectOne(
      (r) =>
        r.url === '/api/workspace/git-log' &&
        r.params.get('cwd') === '/repo' &&
        r.params.get('ref') === 'main' &&
        r.params.get('max') === '20' &&
        r.params.get('skip') === '5',
    );
    logReq.flush({ isRepo: true, commits: [], hasMore: false });
    await logPromise;
  });

  it('posts searchText and gitStage payloads to expected endpoints', async () => {
    const searchPromise = api.searchText({ cwd: '/repo', query: 'foo' });
    const searchReq = httpMock.expectOne('/api/workspace/search');
    expect(searchReq.request.method).toBe('POST');
    expect(searchReq.request.body).toEqual({ cwd: '/repo', query: 'foo' });
    searchReq.flush({ results: [], truncated: false, filesScanned: 0, elapsedMs: 1 });
    await searchPromise;

    const stagePromise = api.gitStage('/repo', ['a.ts']);
    const stageReq = httpMock.expectOne('/api/workspace/git-stage');
    expect(stageReq.request.method).toBe('POST');
    expect(stageReq.request.body).toEqual({ cwd: '/repo', paths: ['a.ts'] });
    stageReq.flush({ isRepo: true, files: [] });
    await stagePromise;
  });

  it('builds raw image preview URLs with optional cache-busting nonce', () => {
    expect(api.rawImageUrl('/repo', 'public/favicon.ico')).toBe(
      '/api/workspace/file-raw?cwd=%2Frepo&path=public%2Ffavicon.ico',
    );
    expect(api.rawImageUrl('/repo', 'public/favicon.ico', 3)).toBe(
      '/api/workspace/file-raw?cwd=%2Frepo&path=public%2Ffavicon.ico&v=3',
    );
  });
});
