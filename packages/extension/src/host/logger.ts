import * as vscode from 'vscode';
import type { RuntimeLogger } from '@morse/runtime';

export class OutputChannelLogger implements RuntimeLogger, vscode.Disposable {
  private readonly channel: vscode.OutputChannel;

  constructor(name = 'Morse') {
    this.channel = vscode.window.createOutputChannel(name);
  }

  log(message: string): void {
    this.append('INFO', message);
  }

  info(message: string): void {
    this.append('INFO', message);
  }

  warn(message: string): void {
    this.append('WARN', message);
  }

  error(message: string, err?: unknown): void {
    const detail =
      err instanceof Error
        ? `: ${err.stack ?? err.message}`
        : err !== undefined
          ? `: ${String(err)}`
          : '';
    this.append('ERROR', `${message}${detail}`);
  }

  debug(message: string): void {
    this.append('DEBUG', message);
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }

  private append(level: string, message: string): void {
    const ts = new Date().toISOString();
    this.channel.appendLine(`[${ts}] [${level}] ${message}`);
  }
}
