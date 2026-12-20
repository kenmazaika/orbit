// Account and activity classification for the admin analytics surface
// (ARCHITECTURE §2.1). Pure reads; the tables are small and the response only
// ever carries counts, never emails, names or workspace ids.
//
// Every probe is defensive: the shared core also runs on self-hosted installs
// where the hosted identity tables (`user`, `obj_users`, `obj_workspace_members`,
// `obj_invitations`, …) do not exist. A missing table classifies as "no rows",
// never as an error.

import { all, first, type Db } from './repo.ts';

export type EmailClass = 'owner' | 'test' | 'external';
export type WorkspaceClass = 'owner' | 'test' | 'synthetic' | 'external';

export const EMAIL_TEST_DOMAINS: readonly string[] = [
  'example.test', 'example.com', 'example.invalid', 'example.org',
];

// Ken's own plus-addressed mailbox aliases on the owner domain are test
// identities created by sprint/onboarding harnesses (`ken+onb-…`, `ken+act…`,
// `ken+e2e…`). This is deliberately narrower than a domain rule: `ken@` and
// any other mailbox on the domain are untouched, and only the owner of that
// mailbox can create a `ken+…` alias.
export const OWNER_ALIAS_DOMAIN = 'lumenthreadlabs.com';
export const OWNER_ALIAS_PREFIX = 'ken+';

// Explicit non-owner, non-external classes in `obj_account_classes` that mean
// "not a real user". Unknown values fall through to the heuristics.
export const TEST_CLASSES: readonly string[] = [
  'test', 'synthetic', 'cleanroom', 'clean-room', 'qa', 'fixture',
  'dummy', 'probe', 'smoke', 'e2e',
];

export function isTestClass(cls: string): boolean {
  return TEST_CLASSES.includes(String(cls || '').toLowerCase());
}

const TEST_TOKEN = '(test|probe|e2e|fixture|dummy|synthetic|cleanroom|clean-room|qa)';
const TEST_RE = new RegExp(`(^|[._+-])${TEST_TOKEN}([._+-]|$)`, 'i');
// Slugs/ids: same tokens as separators (`-`, `_`, `.`, `+`).
const ID_TEST_RE = new RegExp(`(^|[._+-])${TEST_TOKEN}([._+-]|$)`, 'i');

export function parseCsv(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  return String(raw ?? '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
}

export function emailLocalPart(email: string): string {
  const at = String(email || '').toLowerCase().lastIndexOf('@');
  return at >= 0 ? String(email).toLowerCase().slice(0, at) : String(email || '').toLowerCase();
}

export function emailDomain(email: string): string {
  const lower = String(email || '').toLowerCase();
  const at = lower.lastIndexOf('@');
  return at >= 0 ? lower.slice(at + 1) : '';
}

export function isTestEmail(email: string): boolean {
  const lower = String(email || '').toLowerCase();
  if (!lower) return false;
  const local = emailLocalPart(lower);
  const domain = emailDomain(lower);
  if (EMAIL_TEST_DOMAINS.includes(domain)) return true;
  if (domain === OWNER_ALIAS_DOMAIN && local.startsWith(OWNER_ALIAS_PREFIX)) return true;
  return TEST_RE.test(local) || TEST_RE.test(lower);
}

export function isTestIdentifier(value: string): boolean {
  const s = String(value || '').toLowerCase();
  if (!s) return false;
  return ID_TEST_RE.test(s);
}

export type ExplicitClasses = {
  email: Map<string, string>;
  user: Map<string, string>;
  workspace: Map<string, string>;
};

export type ClassificationContext = {
  explicit: ExplicitClasses;
  ownerEmails: Set<string>;
  ownerWorkspaces: Set<string>;
  tables: Set<string>;
};

/** True when a table exists in this database edition. */
export async function hasTable(db: Db, name: string): Promise<boolean> {
  if (!db) return false;
  try {
    const row = await first(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name);
    return Boolean(row);
  } catch {
    return false;
  }
}

/** True when a column exists on a table (capability probe for hosted-only columns). */
export async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  if (!db) return false;
  try {
    const rows = await all(db, `SELECT name FROM pragma_table_info(?)`, table);
    return rows.some((r: any) => String(r?.name) === column);
  } catch {
    try {
      // Fallback for engines without table-valued pragma functions.
      await all(db, `SELECT ${column} FROM ${table} LIMIT 0`);
      return true;
    } catch {
      return false;
    }
  }
}

export async function loadClassification(db: Db, env: any): Promise<ClassificationContext> {
  const explicit: ExplicitClasses = { email: new Map(), user: new Map(), workspace: new Map() };
  const tables = new Set<string>();
  if (db) {
    try {
      const rows = await all(db, "SELECT name FROM sqlite_master WHERE type = 'table'");
      for (const r of rows) tables.add(String(r?.name));
    } catch { /* no schema visible */ }
    if (tables.has('obj_account_classes')) {
      try {
        const rows = await all(db, 'SELECT subject_type, subject_key, class FROM obj_account_classes');
        for (const r of rows) {
          const key = String(r?.subject_key ?? '').toLowerCase();
          const cls = String(r?.class ?? '').toLowerCase();
          if (!key || !cls) continue;
          const bucket = r?.subject_type === 'user' ? explicit.user
            : r?.subject_type === 'workspace' ? explicit.workspace
              : r?.subject_type === 'email' ? explicit.email : null;
          if (bucket) bucket.set(r?.subject_type === 'user' || r?.subject_type === 'workspace' ? String(r.subject_key) : key, cls);
        }
      } catch { /* classification table unreadable → fall back to heuristics */ }
    }
  }
  return {
    explicit,
    ownerEmails: new Set(parseCsv(env?.ORBIT_ADMIN_OWNER_EMAILS)),
    ownerWorkspaces: new Set(parseCsv(env?.ORBIT_ADMIN_OWNER_WORKSPACES)),
    tables,
  };
}

export function emailClass(ctx: ClassificationContext, email: string): EmailClass {
  const lower = String(email || '').toLowerCase();
  const explicit = ctx.explicit.email.get(lower);
  if (explicit === 'owner') return 'owner';
  if (explicit === 'external') return 'external';
  if (explicit && isTestClass(explicit)) return 'test';
  if (ctx.ownerEmails.has(lower)) return 'owner';
  if (isTestEmail(lower)) return 'test';
  return 'external';
}

export function userClass(ctx: ClassificationContext, user: { id?: string | null; email?: string | null }): EmailClass {
  const id = user?.id ? String(user.id) : '';
  if (id) {
    const explicit = ctx.explicit.user.get(id);
    if (explicit === 'owner') return 'owner';
    if (explicit === 'external') return 'external';
    if (explicit && isTestClass(explicit)) return 'test';
  }
  return emailClass(ctx, String(user?.email || ''));
}

export type WorkspaceRow = {
  id: string;
  slug?: string | null;
  name?: string | null;
  settings_json?: string | null;
  created_at?: string | null;
};

export type WorkspaceMemberInfo = {
  user_id: string;
  email?: string | null;
  role?: string | null;
};

function settingsSynthetic(settingsJson: unknown): boolean {
  if (!settingsJson) return false;
  try {
    const parsed = typeof settingsJson === 'string' ? JSON.parse(settingsJson) : settingsJson;
    return Boolean(parsed && parsed.synthetic === true);
  } catch {
    return false;
  }
}

export function workspaceClass(
  ctx: ClassificationContext,
  ws: WorkspaceRow,
  members: WorkspaceMemberInfo[] = [],
): WorkspaceClass {
  const id = String(ws?.id || '');
  const explicit = ctx.explicit.workspace.get(id);
  if (explicit === 'owner') return 'owner';
  if (explicit === 'external') return 'external';
  if (explicit === 'synthetic') return 'synthetic';
  if (explicit === 'test' || (explicit && isTestClass(explicit))) return 'test';
  if (settingsSynthetic(ws?.settings_json)) return 'synthetic';
  if (isTestIdentifier(id) || isTestIdentifier(String(ws?.slug || ''))) return 'synthetic';
  if (ctx.ownerWorkspaces.has(id.toLowerCase())) return 'owner';
  if (members.length === 1) {
    const only = members[0];
    if (userClass(ctx, { id: only.user_id, email: only.email }) === 'owner') return 'owner';
  }
  // A workspace whose members are all test-class identities is a synthetic/test
  // workspace even when its slug is innocuous (e.g. onboarding harness workspaces).
  if (members.length > 0
    && members.every((m) => userClass(ctx, { id: m.user_id, email: m.email }) === 'test')) {
    return 'synthetic';
  }
  return 'external';
}
