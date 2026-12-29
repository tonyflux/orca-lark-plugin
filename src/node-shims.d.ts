// Minimal Node built-in declarations so `tsc -p .` succeeds without @types/node.
declare const process: { platform: string; env: Record<string, string | undefined> }

declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    env?: Record<string, string | undefined>
    timeout?: number
    maxBuffer?: number
    signal?: AbortSignal
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): void
  export function spawn(
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string
      env?: Record<string, string | undefined>
      detached?: boolean
      stdio?: 'ignore' | 'pipe'
    }
  ): { unref(): void; on(event: 'error', listener: (error: Error) => void): void }
}

declare module 'node:fs' {
  export function mkdtempSync(prefix: string): string
  export function writeFileSync(path: string, data: string, options: { mode: number }): void
  export function rmSync(path: string, options: { recursive: boolean; force: boolean }): void
  export interface FSWatcher {
    close(): void
    unref?(): this
    on(event: 'error', listener: (error: Error) => void): this
  }
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function watch(
    filename: string,
    listener?: (eventType: string, filename: string | null) => void
  ): FSWatcher
}


interface PromiseConstructor {
  withResolvers<T>(): {
    promise: Promise<T>
    resolve: (value: T | PromiseLike<T>) => void
    reject: (reason?: unknown) => void
  }
}
declare module 'node:os' {
  export function tmpdir(): string
  export function homedir(): string
}

declare module 'node:path' {
  export const delimiter: string
  export function dirname(path: string): string
  export function join(...paths: string[]): string
}
