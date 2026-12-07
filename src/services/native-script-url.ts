// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

// The pinned DOM declarations omit this native API and its executable sinks.
declare const scriptURLBrand: unique symbol;

export interface NativeTrustedScriptURL {
  readonly [scriptURLBrand]: true;
  toString(): string;
}

export interface ScriptURLPolicy {
  createScriptURL(input: string): NativeTrustedScriptURL;
}

interface ScriptURLPolicyFactory {
  createPolicy(name: string, rules: { createScriptURL(input: string): string }): ScriptURLPolicy;
}

declare const trustedTypes: ScriptURLPolicyFactory | undefined;
declare const Worker: {
  new (scriptURL: string | URL | NativeTrustedScriptURL, options?: WorkerOptions): Worker;
};

declare global {
  interface ServiceWorkerContainer {
    register(
      scriptURL: string | NativeTrustedScriptURL,
      options?: RegistrationOptions
    ): Promise<ServiceWorkerRegistration>;
  }
}

export function getNativeScriptURLPolicyFactory(): ScriptURLPolicyFactory | undefined {
  return typeof trustedTypes === 'undefined' ? undefined : trustedTypes;
}

export function createModuleWorker(scriptURL: URL | NativeTrustedScriptURL): Worker {
  return new Worker(scriptURL, { type: 'module' });
}
