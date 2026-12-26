import { HttpClient, type HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { MorseRpcMethod } from '@morse/protocol';
import { firstValueFrom } from 'rxjs';
import { VsCodeBridgeService } from './vscode-bridge.service';

/**
 * Safely parses a JSON SSE `MessageEvent` payload without throwing on
 * malformed frames.
 */
export function safeParseSse<T>(ev: Event): T | undefined {
  try {
    return JSON.parse((ev as MessageEvent<string>).data) as T;
  } catch {
    return undefined;
  }
}

/**
 * Unified dual-transport seam abstracting HTTP vs. VS Code webview RPC so
 * domain API services avoid repeating `if (this.vscode.isVsCode)` branches.
 */
@Injectable({ providedIn: 'root' })
export class HostTransportService {
  private readonly http = inject(HttpClient);
  private readonly vscode = inject(VsCodeBridgeService);

  get isVsCode(): boolean {
    return this.vscode.isVsCode;
  }

  get<T>(
    url: string,
    rpcMethod: MorseRpcMethod,
    rpcParams?: unknown,
    httpParams?: HttpParams,
  ): Promise<T> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<T>(rpcMethod, rpcParams);
    }
    return firstValueFrom(
      this.http.get<T>(url, httpParams ? { params: httpParams } : undefined),
    );
  }

  post<T>(
    url: string,
    body: unknown,
    rpcMethod: MorseRpcMethod,
    rpcParams?: unknown,
  ): Promise<T> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<T>(rpcMethod, rpcParams);
    }
    return firstValueFrom(this.http.post<T>(url, body));
  }

  patch<T>(
    url: string,
    body: unknown,
    rpcMethod: MorseRpcMethod,
    rpcParams?: unknown,
  ): Promise<T> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<T>(rpcMethod, rpcParams);
    }
    return firstValueFrom(this.http.patch<T>(url, body));
  }

  delete<T>(
    url: string,
    rpcMethod: MorseRpcMethod,
    rpcParams?: unknown,
    httpParams?: HttpParams,
  ): Promise<T> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<T>(rpcMethod, rpcParams);
    }
    return firstValueFrom(
      this.http.delete<T>(
        url,
        httpParams ? { params: httpParams } : undefined,
      ),
    );
  }

  rpc<T>(method: MorseRpcMethod, params?: unknown): Promise<T> {
    return this.vscode.rpc<T>(method, params);
  }
}
