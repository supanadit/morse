import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  deriveArgumentHint,
  isValidPromptTemplateName,
  normalizePromptTemplateName,
  type DeletePromptTemplateRequest,
  type PromptTemplate,
  type PromptTemplateScope,
  type SavePromptTemplateRequest,
} from '@morse/protocol';
import { morsePromptsDir } from '../session/data-dir.js';
import {
  normalizeMorseTemplate,
  serializePromptTemplate,
} from './normalize.js';

export interface FilePromptTemplateStoreOptions {
  /** Override the global prompts directory (defaults to `<morseDataDir>/prompts`). */
  globalDir?: string;
}

export class InvalidPromptTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPromptTemplateError';
  }
}

export class FilePromptTemplateStore {
  private readonly globalDir: string;

  constructor(options?: FilePromptTemplateStoreOptions) {
    this.globalDir = options?.globalDir ?? morsePromptsDir();
  }

  getGlobalDir(): string {
    return this.globalDir;
  }

  private getScopeDir(scope: PromptTemplateScope, cwd?: string): string {
    if (scope === 'global') {
      return this.globalDir;
    }
    const trimmed = cwd?.trim();
    if (!trimmed) {
      throw new InvalidPromptTemplateError(
        'A workspace directory is required for project-scoped prompt templates.',
      );
    }
    return join(trimmed, '.morse', 'prompts');
  }

  private resolveTemplatePath(
    scopeDir: string,
    rawName: string,
  ): { name: string; filePath: string } {
    const name = normalizePromptTemplateName(rawName);
    if (!isValidPromptTemplateName(name)) {
      throw new InvalidPromptTemplateError(
        `Invalid prompt template name "${rawName}". Use letters, numbers, "-", "_", or "/" for nesting.`,
      );
    }
    const root = resolve(scopeDir);
    const filePath = resolve(root, `${name}.md`);
    if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
      throw new InvalidPromptTemplateError(
        `Prompt template path escapes prompts directory: "${rawName}".`,
      );
    }
    return { name, filePath };
  }

  private scanDir(
    dir: string,
    scope: PromptTemplateScope,
  ): PromptTemplate[] {
    if (!existsSync(dir)) return [];
    const results: PromptTemplate[] = [];
    const visit = (currentDir: string) => {
      let entries: string[];
      try {
        entries = readdirSync(currentDir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = join(currentDir, entry);
        let stat;
        try {
          stat = statSync(fullPath);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          visit(fullPath);
          continue;
        }
        if (!stat.isFile() || !entry.endsWith('.md')) continue;
        const rel = relative(dir, fullPath)
          .split(sep)
          .join('/')
          .replace(/\.md$/, '');
        if (!isValidPromptTemplateName(rel)) continue;
        let raw: string;
        try {
          raw = readFileSync(fullPath, 'utf8');
        } catch {
          continue;
        }
        results.push(
          normalizeMorseTemplate(raw, {
            name: rel,
            scope,
            filePath: fullPath,
            editable: true,
            updatedAt: stat.mtime.toISOString(),
          }),
        );
      }
    };
    visit(dir);
    return results;
  }

  list(cwd?: string): PromptTemplate[] {
    const items: PromptTemplate[] = [];
    const trimmedCwd = cwd?.trim();
    if (trimmedCwd) {
      items.push(...this.scanDir(join(trimmedCwd, '.morse', 'prompts'), 'project'));
    }
    items.push(...this.scanDir(this.globalDir, 'global'));
    return items.sort((a, b) => {
      if (a.scope !== b.scope) {
        return a.scope === 'project' ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
  }

  save(req: SavePromptTemplateRequest): PromptTemplate {
    const scopeDir = this.getScopeDir(req.scope, req.cwd);
    const { name, filePath } = this.resolveTemplatePath(scopeDir, req.name);
    const body = req.body.trim();
    if (!body) {
      throw new InvalidPromptTemplateError(
        'Prompt template body cannot be empty.',
      );
    }

    const args = (req.args ?? []).map((arg, idx) => {
      const cleanName = arg.name.trim();
      if (!/^[A-Za-z0-9_-]+$/.test(cleanName)) {
        throw new InvalidPromptTemplateError(
          `Invalid argument name "${arg.name}". Use letters, numbers, "-", or "_".`,
        );
      }
      return {
        name: cleanName,
        label: arg.label?.trim() || cleanName,
        ...(arg.description?.trim()
          ? { description: arg.description.trim() }
          : {}),
        ...(arg.defaultValue !== undefined
          ? { defaultValue: arg.defaultValue }
          : {}),
        required: arg.required,
        ...(arg.placeholder?.trim()
          ? { placeholder: arg.placeholder.trim() }
          : {}),
        ...(arg.variadic ? { variadic: true } : {}),
        ...(arg.inputType ? { inputType: arg.inputType } : {}),
        ...(arg.codeLanguage?.trim()
          ? { codeLanguage: arg.codeLanguage.trim() }
          : {}),
        position: arg.position ?? idx + 1,
        ...(arg.sliceLength !== undefined
          ? { sliceLength: arg.sliceLength }
          : {}),
      };
    });

    const uniqueNames = new Set<string>();
    for (const arg of args) {
      if (uniqueNames.has(arg.name)) {
        throw new InvalidPromptTemplateError(
          `Duplicate argument name "${arg.name}".`,
        );
      }
      uniqueNames.add(arg.name);
    }

    const argumentHint = req.argumentHint?.trim() || deriveArgumentHint(args);
    const source = req.source ?? 'morse';
    const content = serializePromptTemplate({
      description: req.description?.trim() || undefined,
      argumentHint,
      args,
      body,
      source,
    });

    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, 'utf8');

    // Remove the old file if the user renamed this template in the same scope.
    if (req.previousName) {
      const prev = this.resolveTemplatePath(scopeDir, req.previousName);
      if (prev.name !== name && existsSync(prev.filePath)) {
        try {
          unlinkSync(prev.filePath);
        } catch {
          // Ignore cleanup errors for old renamed file.
        }
      }
    }

    const stat = statSync(filePath);
    return normalizeMorseTemplate(content, {
      name,
      scope: req.scope,
      filePath,
      editable: true,
      updatedAt: stat.mtime.toISOString(),
    });
  }

  delete(req: DeletePromptTemplateRequest): boolean {
    const scopeDir = this.getScopeDir(req.scope, req.cwd);
    const { filePath } = this.resolveTemplatePath(scopeDir, req.name);
    if (!existsSync(filePath)) {
      return false;
    }
    unlinkSync(filePath);
    return true;
  }
}
