// Types for runtime.js, the bundle of build/runtime.ts.
import type { Json } from '../types/index.js'

export type { Json }
export type HostTool = { readonly name: string; readonly description: string }
export type HostResult = { readonly text: string; readonly isError: boolean; readonly result: unknown }
export type HostCall = (name: string, input: unknown) => Promise<HostResult>
export type Speculate = (name: string, input: Json | undefined) => Promise<'start' | 'pass' | 'stop'>
export type Notebook = Readonly<Record<string, Json>>
export type Helpers = Readonly<Record<string, string>>
export type Diagnostic = { readonly kind: string; readonly message: string }
type Run = {
  readonly logs?: ReadonlyArray<string>
  readonly truncated?: boolean
  readonly toolCalls: ReadonlyArray<{ readonly name: string }>
  /** Calls served from a run that started before the program reached it. */
  readonly early: number
  /** Calls started early that the program never reached. */
  readonly unused: number
  /** The top-level values of a successful run, by name; empty when it failed. */
  readonly values: Readonly<Record<string, unknown>>
  /** The top-level functions the program declares, as source, by name. */
  readonly helpers: Helpers
}
export type Result =
  | (Run & { readonly ok: true; readonly value: unknown; readonly warnings?: ReadonlyArray<Diagnostic> })
  | (Run & { readonly ok: false; readonly error: Diagnostic })
export declare const callKey: (name: string, input: unknown) => string
export declare const shellSegments: (
  command: string,
  home: string,
) => ReadonlyArray<{ readonly words: ReadonlyArray<string>; readonly text: string }> | undefined
export declare const shellQuote: (words: ReadonlyArray<string>) => string
export declare const execute: (
  code: string,
  tools: ReadonlyArray<HostTool>,
  call: HostCall,
  options: {
    readonly signal: AbortSignal
    readonly notebook: Notebook
    readonly helpers: Helpers
    readonly speculate: Speculate
  },
) => Promise<Result>
export declare const nextNotebook: (
  notebook: Notebook,
  saved: Readonly<Record<string, unknown>>,
  helpers: Helpers,
) => {
  readonly notebook: Record<string, Json>
  readonly saved: ReadonlyArray<string>
  readonly tooBig: ReadonlyArray<string>
}
export declare const nextHelpers: (
  helpers: Helpers,
  fresh: Helpers,
  values: ReadonlyArray<string>,
) => Record<string, string>
