"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { auth } from "../../../auth";
import { AccountApiError } from "../../../lib/account-api";
import type { FormState } from "../../../components/admin/ActionForm";
import { DEPLOYMENT_GRANTS, MEMBER_PERMISSIONS, type OrganizationPermission } from "../../../lib/organization-permissions";
import {
  acceptConversion,
  acceptInvitation,
  askConversion,
  cancelConversion,
  cancelInvitation,
  createOrganization,
  makeInvitation,
  approveConnectRequest,
  denyConnectRequest,
  makeSignInClient,
  setOrganizationNaming,
  revokeSignInClient,
  addDomain,
  checkDomain,
  removeDomain,
  approveByHand,
  retireDeployment,
  submitCarriedPackage,
  uploadUsageReport,
  grantPermission,
  organizationCheckout,
  revokeOrganizationCredential,
  setGrantAllowance,
  withdrawGrant,
  removeMember,
  renameOrganization,
  revokeOldKey,
  setRole,
  type DeploymentGrant,
  type OrganizationRole,
} from "../../../lib/organizations-api";

// Organizations on minerval.ai (docs/organizations.md). The acting person
// always comes from the server session, never from the form; the API checks
// what that person may do in the organization the form names.

async function me(): Promise<string | null> {
  const session = await auth();
  return session?.externalId ?? null;
}

function said(err: unknown, fallback: string): FormState {
  return { error: err instanceof AccountApiError ? err.message : fallback };
}

const field = (form: FormData, name: string) => String(form.get(name) ?? "").trim();
const page = (id: string) => `/account/organizations/${id}`;

export async function createOrganizationAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const name = field(form, "name");
  if (!name) return { error: "Give the organization a name." };
  let id: string;
  try {
    id = (await createOrganization(who, name)).id;
  } catch (err) {
    return said(err, "The organization could not be made.");
  }
  redirect(page(id));
}

export async function renameAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  try {
    await renameOrganization(who, id, field(form, "name"));
  } catch (err) {
    return said(err, "The name could not be changed.");
  }
  revalidatePath(page(id));
  return { notice: "Renamed." };
}

export async function inviteAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  const role = (field(form, "role") === "admin" ? "admin" : "member") as OrganizationRole;
  try {
    const made = await makeInvitation(who, id, role);
    revalidatePath(page(id));
    const base = (process.env.SITE_URL ?? "https://minerval.ai").replace(/\/$/, "");
    return { notice: `Link made. Copy it now: it is shown once. ${base}/join/${made.token}` };
  } catch (err) {
    return said(err, "The invitation could not be made.");
  }
}

export async function cancelInvitationAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  try {
    await cancelInvitation(who, id, field(form, "invitation_id"));
  } catch (err) {
    return said(err, "The invitation could not be cancelled.");
  }
  revalidatePath(page(id));
  return { notice: "Cancelled." };
}

export async function setRoleAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  const role = (field(form, "role") === "admin" ? "admin" : "member") as OrganizationRole;
  try {
    await setRole(who, id, field(form, "account_id"), role);
  } catch (err) {
    return said(err, "The role could not be changed.");
  }
  revalidatePath(page(id));
  return { notice: role === "admin" ? "Now an admin." : "Now a member." };
}

export async function removeMemberAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  const leaving = field(form, "leaving") === "1";
  try {
    await removeMember(who, id, field(form, "account_id"));
  } catch (err) {
    return said(err, "That could not be done.");
  }
  if (leaving) redirect("/account/organizations");
  revalidatePath(page(id));
  return { notice: "Removed." };
}

export async function revokeOldKeyAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  try {
    await revokeOldKey(who, id, field(form, "key_id"));
  } catch (err) {
    return said(err, "The key could not be revoked.");
  }
  revalidatePath(page(id));
  return { notice: "Revoked." };
}

export async function acceptInvitationAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  let id: string;
  try {
    id = (await acceptInvitation(who, field(form, "token"))).id;
  } catch (err) {
    return said(err, "The invitation could not be accepted.");
  }
  redirect(page(id));
}

export async function askConversionAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  // The first admin is named by their contributor page's address or id.
  const raw = field(form, "first_admin");
  const firstAdmin = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] ?? raw;
  try {
    await askConversion(who, field(form, "name"), firstAdmin);
  } catch (err) {
    return said(err, "The request could not be made.");
  }
  revalidatePath("/account/convert");
  return { notice: "Asked. Nothing changes until they accept." };
}

export async function cancelConversionAction(_prev: FormState, _form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  try {
    await cancelConversion(who);
  } catch (err) {
    return said(err, "The request could not be withdrawn.");
  }
  revalidatePath("/account/convert");
  return { notice: "Withdrawn." };
}

export async function acceptConversionAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  let id: string;
  try {
    id = (await acceptConversion(who, field(form, "conversion_id"))).id;
  } catch (err) {
    return said(err, "The account could not be converted.");
  }
  redirect(page(id));
}

// ---- buying owls for the organization (admins, and members granted buy) ----

export async function buyOwlsAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  let url: string;
  try {
    url = await organizationCheckout(who, field(form, "organization_id"), field(form, "pack_id"));
  } catch (err) {
    return said(err, "The purchase could not be started.");
  }
  redirect(url);
}

// ---- what each member and deployment may do as the organization ----

const PERMISSIONS: readonly string[] = [...MEMBER_PERMISSIONS, ...DEPLOYMENT_GRANTS];

export async function grantAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  const permission = field(form, "permission");
  if (!PERMISSIONS.includes(permission)) return { error: "Choose a permission." };
  const accountId = field(form, "account_id");
  const deploymentId = field(form, "deployment_id");
  try {
    await grantPermission(who, id, {
      permission: permission as OrganizationPermission,
      ...(accountId ? { account_id: accountId } : {}),
      ...(deploymentId ? { deployment_id: deploymentId } : {}),
    });
  } catch (err) {
    return said(err, "The permission could not be given.");
  }
  revalidatePath(page(id));
  return { notice: `Given ${permission}.` };
}

export async function revokeCredentialAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  const kind = field(form, "kind") === "mcp_client" ? "mcp_client" : "api_key";
  try {
    await revokeOrganizationCredential(who, id, kind, field(form, "credential_id"));
  } catch (err) {
    return said(err, "The credential could not be revoked.");
  }
  revalidatePath(page(id));
  return { notice: "Revoked." };
}

export async function setAllowanceAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  const raw = field(form, "allowance_owls");
  const owls = raw === "" ? null : Number(raw);
  if (owls !== null && !(Number.isFinite(owls) && owls >= 0)) return { error: "An allowance is a number of owls, or blank for none." };
  try {
    await setGrantAllowance(who, id, field(form, "grant_id"), owls);
  } catch (err) {
    return said(err, "The allowance could not be set.");
  }
  revalidatePath(page(id));
  return { notice: owls === null ? "No allowance: the whole balance." : `Allowance set to ${owls} owls in all.` };
}

export async function withdrawGrantAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const id = field(form, "organization_id");
  try {
    await withdrawGrant(who, id, field(form, "grant_id"));
  } catch (err) {
    return said(err, "The permission could not be withdrawn.");
  }
  revalidatePath(page(id));
  return { notice: "Withdrawn." };
}

// ---- connecting a deployment ----

export async function approveConnectAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  const grants = form.getAll("grant").map(String).filter((g): g is DeploymentGrant => (DEPLOYMENT_GRANTS as readonly string[]).includes(g));
  if (grants.length === 0) return { error: "Tick at least one thing it may do, or deny it." };
  const allowanceText = field(form, "allowance_owls");
  const allowance = allowanceText === "" ? null : Number(allowanceText);
  if (allowance !== null && (!Number.isFinite(allowance) || allowance < 0)) return { error: "An allowance is a number of owls, zero or more, or empty for none." };
  let returnTo: string | null = null;
  try {
    returnTo = (await approveConnectRequest(who, field(form, "code"), organizationId, field(form, "name"), grants, grants.includes("spend") ? allowance : null)).return_to ?? null;
  } catch (err) {
    return said(err, "The deployment could not be approved.");
  }
  // Back to the deployment's own Overview, where it stated one, which checks
  // at once and shows it connected; otherwise to the organization's
  // Deployments tab. The address was shown on the page before approving.
  if (returnTo && /^https?:\/\//.test(returnTo) && field(form, "go_back") !== "no") redirect(returnTo);
  redirect(`${page(organizationId)}?tab=deployments&approved=1`);
}

/**
 * Make an organization from the page that approves a deployment, for
 * someone who admins none yet, and go on approving there with it chosen.
 */
export async function createOrganizationForConnectAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const name = field(form, "name");
  if (!name) return { error: "Give the organization a name." };
  const code = field(form, "code");
  let id: string;
  try {
    id = (await createOrganization(who, name)).id;
  } catch (err) {
    return said(err, "The organization could not be made.");
  }
  redirect(`/connect?code=${encodeURIComponent(code)}&organization=${encodeURIComponent(id)}`);
}

/** The text of a file in a form, or of the field beside it where the person pasted it instead. */
async function textOf(form: FormData, fileField: string, textField: string): Promise<string> {
  const file = form.get(fileField);
  if (file && typeof file === "object" && "text" in file && (file as File).size > 0) return (await (file as File).text()).trim();
  return field(form, textField);
}

export async function approveByHandAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  const request = await textOf(form, "request_file", "request");
  if (!request) return { error: "Paste the request the deployment shows, whole, or choose the file it is in." };
  const grants = form.getAll("grant").map(String).filter((g): g is DeploymentGrant => (DEPLOYMENT_GRANTS as readonly string[]).includes(g));
  if (grants.length === 0) return { error: "Tick at least one thing it may do." };
  const allowanceText = field(form, "allowance_owls");
  const allowance = allowanceText === "" ? null : Number(allowanceText);
  if (allowance !== null && (!Number.isFinite(allowance) || allowance < 0)) return { error: "An allowance is a number of owls, zero or more, or empty for none." };
  try {
    const done = await approveByHand(who, organizationId, request, field(form, "name"), grants, grants.includes("spend") ? allowance : null);
    revalidatePath(page(organizationId));
    return { notice: `Approved. Its key is ${done.key_id.slice(0, 8)}…: the deployment shows the same. What it sends now travels as files.` };
  } catch (err) {
    return said(err, "The deployment could not be approved.");
  }
}

export async function uploadUsageReportAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  const files = form.getAll("report_file").filter((f): f is File => typeof f === "object" && f !== null && "text" in f && (f as File).size > 0);
  if (files.length === 0) return { error: "Choose the report files the deployment wrote (usage-report-YYYY-MM-DD-rN.json)." };
  const said_: string[] = [];
  for (const f of files) {
    try {
      const r = await uploadUsageReport(who, organizationId, (await f.text()).trim());
      said_.push(`${r.period} revision ${r.revision}: ${r.recorded ? "recorded" : "already recorded"}`);
    } catch (err) {
      return { error: `${f.name}: ${err instanceof AccountApiError ? err.message : "could not be uploaded."}${said_.length ? ` Before it: ${said_.join("; ")}.` : ""}` };
    }
  }
  revalidatePath(page(organizationId));
  return { notice: said_.join("; ") + "." };
}

export async function submitCarriedPackageAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  const files = form.getAll("package_file").filter((f): f is File => typeof f === "object" && f !== null && "text" in f && (f as File).size > 0);
  if (files.length === 0) return { error: "Choose the package files the deployment's Outbox wrote." };
  const out: string[] = [];
  for (const f of files) {
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(await f.text()) as Record<string, unknown>;
    } catch {
      return { error: `${f.name} is not a package: it is not JSON. Choose the file the Outbox wrote, as it is.` };
    }
    const kind = typeof pkg.format === "string" && pkg.format.includes("mandate") ? "mandate" : "page";
    try {
      const r = await submitCarriedPackage(who, organizationId, kind, pkg);
      out.push(`${f.name}: ${typeof r.in_words === "string" ? r.in_words : "admitted"}`);
    } catch (err) {
      return { error: `${f.name}: ${err instanceof AccountApiError ? err.message : "could not be submitted."}${out.length ? ` Before it: ${out.join(" ")}` : ""}` };
    }
  }
  revalidatePath(page(organizationId));
  return { notice: out.join(" ") };
}

export async function setNamingAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  const on = field(form, "on") === "1";
  try {
    await setOrganizationNaming(who, organizationId, on);
  } catch (err) {
    return said(err, "The choice could not be saved.");
  }
  revalidatePath(page(organizationId));
  return { notice: on ? "From now on, what a member puts on the record as the organization names them beside it." : "From now on, the public record names the organization alone." };
}

export async function makeSignInClientAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  const redirects = field(form, "redirect_uris").split(/[\s,]+/).filter(Boolean);
  try {
    const c = await makeSignInClient(who, organizationId, field(form, "name"), redirects);
    revalidatePath(page(organizationId));
    return {
      notice:
        `Registered. Set these on the deployment, in its web app's settings, and keep the secret: it is shown this once. ` +
        `AUTH_OIDC_ISSUER=${c.issuer}  AUTH_OIDC_ID=${c.client_id}  AUTH_OIDC_SECRET=${c.client_secret}`,
    };
  } catch (err) {
    return said(err, "The client could not be registered.");
  }
}

export async function revokeSignInClientAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  try {
    await revokeSignInClient(who, organizationId, field(form, "client_id"));
  } catch (err) {
    return said(err, "The client could not be revoked.");
  }
  revalidatePath(page(organizationId));
  return { notice: "Revoked. No one signs in to that deployment through minerval.ai again." };
}

export async function addDomainAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  try {
    const d = await addDomain(who, organizationId, field(form, "domain"));
    revalidatePath(page(organizationId));
    return { notice: `Added. Put a TXT record at ${d.record.name} saying ${d.record.value}, then check it.` };
  } catch (err) {
    return said(err, "The domain could not be added.");
  }
}

export async function checkDomainAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  try {
    const d = await checkDomain(who, organizationId, field(form, "domain_id"));
    revalidatePath(page(organizationId));
    return d.state === "confirmed" || d.state === "looking" ? { notice: d.in_words } : { error: d.last_error ?? d.in_words };
  } catch (err) {
    return said(err, "The domain could not be checked.");
  }
}

export async function removeDomainAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  try {
    await removeDomain(who, organizationId, field(form, "domain_id"));
  } catch (err) {
    return said(err, "The domain could not be removed.");
  }
  revalidatePath(page(organizationId));
  return { notice: "Removed. It is no longer shown or checked." };
}

export async function retireDeploymentAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  const organizationId = field(form, "organization_id");
  try {
    await retireDeployment(who, organizationId, field(form, "deployment_id"));
  } catch (err) {
    return said(err, "The deployment could not be retired.");
  }
  revalidatePath(page(organizationId));
  return { notice: "Retired. Its key no longer works here; it says so on its own pages the next time it asks." };
}

export async function denyConnectAction(_prev: FormState, form: FormData): Promise<FormState> {
  const who = await me();
  if (!who) return { error: "Not signed in." };
  try {
    await denyConnectRequest(who, field(form, "code"));
  } catch (err) {
    return said(err, "The request could not be denied.");
  }
  return { notice: "Denied. The deployment is told so." };
}
