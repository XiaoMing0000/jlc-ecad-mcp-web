import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { apiRequest } from '../api/client.js';
import { loginViaCdp, trySavedLogin } from '../auth/cdp-login.js';
import type { LoginResult } from '../auth/login.js';
import { findChromeBinary } from '../cdp/chrome.js';
import { DEFAULT_EDITOR_URL } from '../cdp/login-watch.js';
import { getLoginTimeoutMs } from '../config.js';
import { logDebug, logError, logInfo } from '../logger.js';
import { SessionLoadError } from '../session.js';
import { isRecord } from '../utils.js';
import { formatRawResponse, formatToolError } from './format.js';

const LOGOUT_PATH = '/api/editor/logout';

let activeLogin: Promise<unknown> | null = null;

export const LOGIN_TOOL = {
  name: 'jlc_ecad_login',
  title: 'Sign in to JLC ECAD',
  description:
    'In-client fallback for signing in to JLC ECAD (jlc-ecad.com). Prefer the CLI when the client can run shell commands: ' +
    '`npx -y jlc-ecad-mcp-web login` (or `node dist/index.js login` from the repository). ' +
    'This tool requires explicit user confirmation: call without confirm first to get a confirmation prompt, ' +
    'ask the user whether they want to sign in, then call again with {"confirm": true} only after the user agrees. ' +
    'It tries the current session, saved editor cookies, and saved passport cookies first; if none work, it opens ' +
    'https://www.jlc-ecad.com/editor in Chrome via CDP and waits for a successful /api/editor/user response. ' +
    'Call jlc_ecad_get_user again after signing in.',
  inputSchema: z.looseObject({
    confirm: z.boolean().optional().describe('Set to true only after the user explicitly confirms they want to sign in.'),
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};

export const LOGOUT_TOOL = {
  name: 'jlc_ecad_logout',
  title: 'Sign out of JLC ECAD',
  description:
    'Sign out of JLC ECAD (jlc-ecad.com) with GET /api/editor/logout, invalidating the server-side session for the saved cookies. ' +
    'This does not delete locally saved cookies; run `npx -y jlc-ecad-mcp-web logout` (or `node dist/index.js logout`) to remove them from disk. ' +
    'Returns the raw JSON response from the editor backend.',
  inputSchema: z.looseObject({}),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
};

export async function handleLogin(args: unknown): Promise<CallToolResult> {
  const confirm = isRecord(args) && args.confirm === true;
  if (!confirm) {
    return { content: [{ type: 'text', text: confirmationText() }] };
  }

  try {
    const saved = await trySavedLogin();
    if (saved) {
      return successResponse(saved);
    }
  } catch (error) {
    if (error instanceof SessionLoadError) {
      logError(`Invalid session file: ${error.message}`);
    } else {
      logDebug(`Saved credential check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (activeLogin) {
    return { content: [{ type: 'text', text: inProgressText() }] };
  }

  // Fail fast with a real error instead of claiming a window will open.
  try {
    await findChromeBinary();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`Cannot start JLC ECAD login: ${message}`);
    return {
      isError: true,
      content: [{ type: 'text', text: `Cannot start JLC ECAD login: ${message}` }],
    };
  }

  activeLogin = loginViaCdp({ timeoutMs: getLoginTimeoutMs(), skipFastPath: true })
    .then((result) => {
      logInfo(`JLC ECAD login successful; session saved to ${result.sessionPath ?? 'the session file'}.`);
      return result;
    })
    .catch((error: unknown) => {
      logError(`JLC ECAD login failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    })
    .finally(() => {
      activeLogin = null;
    });
  void activeLogin.catch(() => undefined);

  return { content: [{ type: 'text', text: startedText() }] };
}

export async function handleLogout(): Promise<CallToolResult> {
  try {
    const response = await apiRequest({ method: 'GET', path: LOGOUT_PATH, retryTool: LOGOUT_TOOL.name });
    return { content: [{ type: 'text', text: formatRawResponse(response) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logDebug(`${LOGOUT_TOOL.name} failed: ${message}`);
    return {
      isError: true,
      content: [{ type: 'text', text: formatToolError(error, message) }],
    };
  }
}

function confirmationText(): string {
  return [
    'JLC ECAD login requires explicit user confirmation.',
    '',
    'Ask the user whether they want to sign in. Do not open a browser or start any login flow before they agree.',
    '',
    'Preferred: run the CLI login in a terminal:',
    '  npx -y jlc-ecad-mcp-web login',
    '  (from this repository: node dist/index.js login)',
    'After it completes, call jlc_ecad_get_user again.',
    '',
    'If the client cannot run shell commands, call jlc_ecad_login again with:',
    '  {"confirm": true}',
  ].join('\n');
}

function successResponse(result: LoginResult): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: [
          'Already signed in to JLC ECAD.',
          `Session saved to: ${result.sessionPath ?? 'the session file'}`,
          'Call jlc_ecad_get_user again to fetch the profile.',
          ...cookieEnvWarning(),
        ].join('\n'),
      },
    ],
  };
}

function startedText(): string {
  return [
    'JLC ECAD login started via Chrome CDP.',
    '',
    'A Chrome window should open at:',
    DEFAULT_EDITOR_URL,
    '',
    'Sign in there. The login completes when the editor calls /api/editor/user successfully;',
    'the session is saved automatically. Then call jlc_ecad_get_user again.',
    ...cookieEnvWarning(),
  ].join('\n');
}

function inProgressText(): string {
  return [
    'A JLC ECAD login is already in progress.',
    'Complete sign-in in the opened Chrome window, then call jlc_ecad_get_user again.',
    ...cookieEnvWarning(),
  ].join('\n');
}

function cookieEnvWarning(): string[] {
  return process.env.JLC_ECAD_COOKIE?.trim() ? ['', 'Note: JLC_ECAD_COOKIE is set and takes precedence over the saved session file.'] : [];
}
