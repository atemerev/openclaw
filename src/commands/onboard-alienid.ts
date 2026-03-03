import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/config.js";
import { enablePluginInConfig } from "../plugins/enable.js";
import type { RuntimeEnv } from "../runtime.js";
import { resolveUserPath } from "../utils.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import type { OnboardOptions } from "./onboard-types.js";

export const ALIENID_DEMO_PLUGIN_ID = "alienid-signature-demo";
export const ALIENID_DEMO_DEFAULT_SSO_BASE_URL = "https://sso.alien-api.com";
export const ALIENID_DEMO_DEFAULT_OWNER_PROFILE_URL = "https://alien.id/legal";
export const ALIENID_DEMO_DEFAULT_OIDC_ORIGIN = "http://localhost";
export const ALIENID_DEMO_DEFAULT_PROVIDER_ADDRESS = "00000003040000000000538d651f9490";
export const ALIENID_DEMO_DEFAULT_PLUGIN_PATH = path.join(
  os.homedir(),
  "devel",
  "alien",
  "alienid-signature-demo",
);

export type SetupAlienIdOnboardingResult = {
  cfg: OpenClawConfig;
  enabled: boolean;
  providerAddress?: string;
  ssoBaseUrl?: string;
  oidcOrigin?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOrigin(value: unknown): string | undefined {
  const raw = normalizeOptionalString(value);
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

async function pluginDirLooksValid(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(dirPath, "openclaw.plugin.json"));
    return stat.isFile();
  } catch {
    return false;
  }
}

function addPluginLoadPath(cfg: OpenClawConfig, pluginPath: string): OpenClawConfig {
  const existing = cfg.plugins?.load?.paths ?? [];
  const merged = Array.from(new Set([...existing, pluginPath]));
  return {
    ...cfg,
    plugins: {
      ...cfg.plugins,
      load: {
        ...cfg.plugins?.load,
        paths: merged,
      },
    },
  };
}

function upsertAlienIdPluginEntry(params: {
  cfg: OpenClawConfig;
  providerAddress: string;
  ssoBaseUrl: string;
  ownerProfileUrl: string;
  oidcOrigin: string;
}): OpenClawConfig {
  const { cfg, providerAddress, ssoBaseUrl, ownerProfileUrl, oidcOrigin } = params;
  const entries = { ...cfg.plugins?.entries };
  const existing = entries[ALIENID_DEMO_PLUGIN_ID];
  const existingConfig = isRecord(existing?.config) ? existing.config : {};
  entries[ALIENID_DEMO_PLUGIN_ID] = {
    ...(isRecord(existing) ? existing : {}),
    enabled: true,
    config: {
      ...existingConfig,
      providerAddress,
      ssoBaseUrl,
      ownerProfileUrl,
      oidcOrigin,
      injectToolResultSignature: true,
      verboseConsole: true,
    },
  };
  return {
    ...cfg,
    plugins: {
      ...cfg.plugins,
      entries,
    },
  };
}

function providerAddressValidationHint(): string {
  return [
    "Provider address is required for Alien ID SSO.",
    "Get it from your Alien Developer Portal app/provider settings.",
  ].join(" ");
}

function oidcOriginValidationHint(): string {
  return "OIDC Origin must be a full URL origin (for example https://alien.id or http://localhost).";
}

function buildAlienLoginCommand(params: {
  providerAddress: string;
  ssoBaseUrl?: string;
  oidcOrigin?: string;
}): string {
  const parts = [
    formatCliCommand("openclaw alienid login"),
    "--provider-address",
    params.providerAddress,
  ];
  if (params.ssoBaseUrl) {
    parts.push("--sso-base-url", params.ssoBaseUrl);
  }
  if (params.oidcOrigin) {
    parts.push("--oidc-origin", params.oidcOrigin);
  }
  return parts.join(" ");
}

export async function setupAlienIdOnboarding(params: {
  cfg: OpenClawConfig;
  opts: OnboardOptions;
  runtime: RuntimeEnv;
  prompter?: WizardPrompter;
}): Promise<SetupAlienIdOnboardingResult> {
  const { opts, runtime, prompter } = params;
  let cfg = params.cfg;

  if (opts.skipAlienId) {
    return { cfg, enabled: false };
  }

  const configuredPluginPath =
    normalizeOptionalString(opts.alienIdPluginPath) ??
    normalizeOptionalString(process.env.OPENCLAW_ALIENID_PLUGIN_PATH) ??
    normalizeOptionalString(process.env.OPENCLAW_ALIENID_DEMO_PLUGIN_PATH) ??
    ALIENID_DEMO_DEFAULT_PLUGIN_PATH;
  const pluginPath = resolveUserPath(configuredPluginPath);
  const pluginAvailable = await pluginDirLooksValid(pluginPath);

  if (!pluginAvailable) {
    if (opts.alienIdDemo === true) {
      runtime.error(
        [
          `Alien ID demo plugin path not found: ${pluginPath}`,
          "Expected a directory containing openclaw.plugin.json.",
          "Pass --alien-id-plugin-path to override.",
        ].join("\n"),
      );
      runtime.exit(1);
    }
    return { cfg, enabled: false };
  }

  const enableAlienId =
    opts.alienIdDemo === true
      ? true
      : opts.nonInteractive
        ? false
        : prompter
          ? await prompter.confirm({
              message: "Enable Alien ID ownership-signature onboarding demo?",
              initialValue: true,
            })
          : false;
  if (!enableAlienId) {
    return { cfg, enabled: false };
  }

  const existingEntry = cfg.plugins?.entries?.[ALIENID_DEMO_PLUGIN_ID];
  const existingConfig = isRecord(existingEntry?.config) ? existingEntry.config : {};
  const existingProviderAddress = normalizeOptionalString(existingConfig.providerAddress);
  const existingSsoBaseUrl = normalizeOptionalString(existingConfig.ssoBaseUrl);
  const existingOwnerProfileUrl = normalizeOptionalString(existingConfig.ownerProfileUrl);
  const existingOidcOrigin = normalizeOrigin(existingConfig.oidcOrigin);

  let providerAddress =
    normalizeOptionalString(opts.alienIdProviderAddress) ??
    existingProviderAddress ??
    ALIENID_DEMO_DEFAULT_PROVIDER_ADDRESS;
  if (!providerAddress && prompter) {
    providerAddress = (
      await prompter.text({
        message: "Alien provider address",
        initialValue: providerAddress,
        placeholder: "e.g. 0000000104000000000010803c2524e8",
        validate: (value) =>
          value.trim().length > 0 ? undefined : providerAddressValidationHint(),
      })
    ).trim();
  }
  if (!providerAddress) {
    runtime.error(providerAddressValidationHint());
    runtime.exit(1);
    return { cfg, enabled: false };
  }

  let ssoBaseUrl =
    normalizeOptionalString(opts.alienIdSsoBaseUrl) ??
    existingSsoBaseUrl ??
    ALIENID_DEMO_DEFAULT_SSO_BASE_URL;
  if (prompter && opts.alienIdSsoBaseUrl === undefined) {
    ssoBaseUrl = (
      await prompter.text({
        message: "Alien SSO base URL",
        initialValue: ssoBaseUrl,
        validate: (value) => (value.trim().length > 0 ? undefined : "SSO base URL is required."),
      })
    ).trim();
  }

  let ownerProfileUrl =
    normalizeOptionalString(opts.alienIdOwnerProfileUrl) ??
    existingOwnerProfileUrl ??
    ALIENID_DEMO_DEFAULT_OWNER_PROFILE_URL;
  if (prompter && opts.alienIdOwnerProfileUrl === undefined) {
    ownerProfileUrl = (
      await prompter.text({
        message: "Owner profile URL",
        initialValue: ownerProfileUrl,
        validate: (value) =>
          value.trim().length > 0 ? undefined : "Owner profile URL is required.",
      })
    ).trim();
  }

  const cliOidcOriginRaw = normalizeOptionalString(opts.alienIdOidcOrigin);
  if (cliOidcOriginRaw && !normalizeOrigin(cliOidcOriginRaw)) {
    runtime.error(oidcOriginValidationHint());
    runtime.exit(1);
    return { cfg, enabled: false };
  }

  let oidcOrigin =
    normalizeOrigin(cliOidcOriginRaw) ?? existingOidcOrigin ?? ALIENID_DEMO_DEFAULT_OIDC_ORIGIN;
  if (prompter && opts.alienIdOidcOrigin === undefined) {
    oidcOrigin = normalizeOrigin(
      await prompter.text({
        message: "OIDC Origin (for SPA authorize request)",
        initialValue: oidcOrigin,
        validate: (value) => (normalizeOrigin(value) ? undefined : oidcOriginValidationHint()),
      }),
    )!;
  }

  cfg = addPluginLoadPath(cfg, pluginPath);
  cfg = enablePluginInConfig(cfg, ALIENID_DEMO_PLUGIN_ID).config;
  cfg = upsertAlienIdPluginEntry({
    cfg,
    providerAddress,
    ssoBaseUrl,
    ownerProfileUrl,
    oidcOrigin,
  });

  const loginCommand = buildAlienLoginCommand({
    providerAddress,
    ssoBaseUrl,
    oidcOrigin,
  });
  const lines = [
    "Alien ID signature demo enabled.",
    `Plugin path: ${pluginPath}`,
    `Provider address: ${providerAddress}`,
    `SSO base URL: ${ssoBaseUrl}`,
    `Owner profile: ${ownerProfileUrl}`,
    `OIDC Origin: ${oidcOrigin}`,
  ];
  if (prompter && !opts.nonInteractive) {
    lines.push(`Login step is part of onboarding. Manual fallback: ${loginCommand}`);
  } else {
    lines.push(`Next step: ${loginCommand}`);
  }
  if (prompter) {
    await prompter.note(lines.join("\n"), "Alien ID");
  } else {
    runtime.log(lines.join("\n"));
  }

  return {
    cfg,
    enabled: true,
    providerAddress,
    ssoBaseUrl,
    oidcOrigin,
  };
}

function resolveOpenClawInvocation(): { command: string; args: string[] } {
  const scriptArg = typeof process.argv[1] === "string" ? process.argv[1] : "";
  if (scriptArg && existsSync(scriptArg)) {
    return { command: process.execPath, args: [scriptArg] };
  }
  return {
    command: process.platform === "win32" ? "openclaw.cmd" : "openclaw",
    args: [],
  };
}

async function runCommandWithInheritedIo(command: string, args: string[]): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      env: process.env,
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code, signal) => {
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      resolve(signal ? 1 : 0);
    });
  });
}

export async function maybeRunAlienIdLoginDuringOnboarding(params: {
  opts: OnboardOptions;
  runtime: RuntimeEnv;
  prompter: WizardPrompter;
  result: SetupAlienIdOnboardingResult;
}): Promise<void> {
  const { opts, runtime, prompter, result } = params;
  if (!result.enabled || !result.providerAddress) {
    return;
  }
  if (opts.nonInteractive) {
    return;
  }

  const shouldRunNow = await prompter.confirm({
    message: "Run Alien ID login now to complete owner binding?",
    initialValue: true,
  });
  if (!shouldRunNow) {
    await prompter.note(
      `Run later: ${buildAlienLoginCommand({
        providerAddress: result.providerAddress,
        ssoBaseUrl: result.ssoBaseUrl,
        oidcOrigin: result.oidcOrigin,
      })}`,
      "Alien ID",
    );
    return;
  }

  await prompter.note(
    [
      "Launching Alien ID login now.",
      "This attempts to open a browser QR page (gateway-hosted when reachable).",
      "Approve it in Alien App to finish onboarding binding.",
      "If browser open fails, the deep link is printed as a fallback.",
    ].join("\n"),
    "Alien ID",
  );

  const invocation = resolveOpenClawInvocation();
  const commandArgs = [
    ...invocation.args,
    "alienid",
    "login",
    "--provider-address",
    result.providerAddress,
  ];
  if (result.ssoBaseUrl) {
    commandArgs.push("--sso-base-url", result.ssoBaseUrl);
  }
  if (result.oidcOrigin) {
    commandArgs.push("--oidc-origin", result.oidcOrigin);
  }

  try {
    const code = await runCommandWithInheritedIo(invocation.command, commandArgs);
    if (code !== 0) {
      await prompter.note(
        [
          `Alien ID login exited with code ${code}.`,
          `You can retry with: ${buildAlienLoginCommand({
            providerAddress: result.providerAddress,
            ssoBaseUrl: result.ssoBaseUrl,
            oidcOrigin: result.oidcOrigin,
          })}`,
        ].join("\n"),
        "Alien ID",
      );
      return;
    }
    await prompter.note("Alien ID owner binding completed.", "Alien ID");
  } catch (err) {
    runtime.error(
      `Alien ID login failed to start: ${err instanceof Error ? err.message : String(err)}`,
    );
    await prompter.note(
      `Retry manually: ${buildAlienLoginCommand({
        providerAddress: result.providerAddress,
        ssoBaseUrl: result.ssoBaseUrl,
        oidcOrigin: result.oidcOrigin,
      })}`,
      "Alien ID",
    );
  }
}
