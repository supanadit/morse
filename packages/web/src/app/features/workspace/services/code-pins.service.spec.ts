import { TestBed } from '@angular/core/testing';
import { CodePinsService } from './code-pins.service';

describe('CodePinsService', () => {
  let service: CodePinsService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(CodePinsService);
  });

  it('scopes pins by session, deduplicates path pins, and supports note updates', () => {
    const p1 = service.addPathPin('s1', '/repo', 'src/a.ts', 'file');
    const p1Dup = service.addPathPin('s1', '/repo', 'src/a.ts', 'file');
    expect(p1Dup.id).toBe(p1.id);

    service.addPin('s2', '/repo', 'src/b.ts', {
      startLine: 10,
      endLine: 12,
      text: 'const x = 1;',
    });
    expect(service.pinsForSession('s1')).toHaveLength(1);
    expect(service.pinsForSession('s2')).toHaveLength(1);

    service.updateNote(p1.id, 'Important file');
    expect(service.pinsForSession('s1')[0]?.note).toBe('Important file');

    service.updateNote(p1.id, '   ');
    expect(service.pinsForSession('s1')[0]?.note).toBeUndefined();
  });

  it('rekeys draft session pins, formats prompt blocks, and clears a session', () => {
    service.addPin('draft-1', '/repo', 'src/app.ts', {
      startLine: 1,
      endLine: 2,
      text: 'export {};',
    });

    service.rekeySession('draft-1', 'real-1');
    expect(service.pinsForSession('draft-1')).toHaveLength(0);
    expect(service.pinsForSession('real-1')).toHaveLength(1);

    const formatted = service.formatForPrompt('real-1');
    expect(formatted).toContain('attached_pin');
    expect(formatted).toContain('src/app.ts');

    service.clearSession('real-1');
    expect(service.pinsForSession('real-1')).toHaveLength(0);
  });
});
