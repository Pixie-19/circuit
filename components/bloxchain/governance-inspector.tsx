"use client";

import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";

import { errorMessage, parseAddressInput, type ReadField } from "@/lib/bloxchain/account-reads";
import { formatTimeLock } from "@/lib/bloxchain/creation-params";
import {
  compareGrant,
  compareSchema,
  coreRoleName,
  missingGrants,
  missingSchemas,
  shortHash,
  shortSignature,
  whitelistTotals,
  type Baseline,
  type RowComparison,
  type RowStatus,
} from "@/lib/bloxchain/governance-model";
import {
  readBaseline,
  readFunctionDetails,
  readGovernanceSummary,
  type FunctionEntry,
  type GovernanceSummary,
  type RoleEntry,
} from "@/lib/bloxchain/governance-reads";
import { useGovernanceReader } from "@/lib/bloxchain/use-governance-reader";
import { AddressValue, Badge, Row } from "./ui";

/* -------------------------------------------------------------------------- */
/*  Small presentational pieces                                               */
/* -------------------------------------------------------------------------- */

function Unavailable({ error }: { error: string }) {
  return (
    <div className="space-y-1">
      <Badge tone="warn">Unavailable</Badge>
      <p className="break-words text-xs text-gray-500">{error}</p>
    </div>
  );
}

function Field<T>({
  label,
  field,
  render,
}: {
  label: string;
  field: ReadField<T>;
  render: (value: T) => ReactNode;
}) {
  return (
    <Row label={label}>{field.ok ? render(field.value) : <Unavailable error={field.error} />}</Row>
  );
}

const STATUS_TONE: Record<RowStatus, "good" | "warn"> = {
  default: "good",
  modified: "warn",
  custom: "warn",
};

function StatusBadge({ comparison }: { comparison: RowComparison | null }) {
  if (!comparison) return null;
  return (
    <span title={comparison.differences.join("; ")}>
      <Badge tone={STATUS_TONE[comparison.status]}>{comparison.status}</Badge>
    </span>
  );
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="text-sm font-semibold uppercase tracking-wide text-gray-700">{children}</h3>;
}

function AddressList({ addresses, empty }: { addresses: readonly string[]; empty: string }) {
  if (addresses.length === 0) return <span className="text-sm text-gray-500">{empty}</span>;
  return (
    <ul className="space-y-1">
      {addresses.map((address) => (
        <li key={address}>
          <AddressValue address={address} />
        </li>
      ))}
    </ul>
  );
}

/* -------------------------------------------------------------------------- */
/*  Roles                                                                     */
/* -------------------------------------------------------------------------- */

function RoleCard({
  entry,
  baseline,
  names,
}: {
  entry: RoleEntry;
  baseline: Baseline | null;
  names: Map<string, string>;
}) {
  if (!entry.ok) {
    return (
      <div className="rounded-md border border-[#E5E7EB] p-3">
        <p className="font-mono text-xs text-gray-600">{shortHash(entry.hash)}</p>
        <Unavailable error={entry.error} />
      </div>
    );
  }

  const label = coreRoleName(entry.hash) ?? entry.info.name;
  const removed = baseline ? missingGrants(entry.hash, entry.grants, baseline) : [];

  return (
    <div className="space-y-3 rounded-md border border-[#E5E7EB] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-[#111827]">{label}</span>
        {entry.info.isProtected && <Badge tone="neutral">protected</Badge>}
        {!entry.info.nameMatchesHash && <Badge tone="bad">name does not match hash</Badge>}
      </div>
      <p className="break-all font-mono text-xs text-gray-500">{entry.hash}</p>
      <p className="text-xs text-gray-600">
        Wallets: {entry.info.walletCount.toString()} of max {entry.info.maxWallets.toString()}
      </p>
      <AddressList addresses={entry.wallets} empty="No wallets" />

      <details>
        <summary className="cursor-pointer text-sm text-blue-700">
          {entry.grants.length} function grants
        </summary>
        <ul className="mt-2 space-y-2">
          {entry.grants.map((grant) => {
            const comparison = baseline ? compareGrant(entry.hash, grant, baseline) : null;
            const name = names.get(grant.selector.toLowerCase());
            return (
              <li key={grant.selector} className="space-y-1 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-gray-200">{name ?? grant.selector}</span>
                  {name && <span className="font-mono text-gray-500">{grant.selector}</span>}
                  <StatusBadge comparison={comparison} />
                </div>
                <p className="text-gray-600">{grant.actions.join(" | ") || "no actions"}</p>
              </li>
            );
          })}
        </ul>
        {removed.length > 0 && (
          <p className="mt-2 text-xs text-amber-700">
            Missing vs baseline ({removed.length}):{" "}
            {removed.map((s) => names.get(s) ?? s).join(", ")}
          </p>
        )}
      </details>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Functions (schema + whitelist + hooks)                                    */
/* -------------------------------------------------------------------------- */

function FunctionCard({ entry, baseline }: { entry: FunctionEntry; baseline: Baseline | null }) {
  const comparison =
    entry.schema.ok && baseline ? compareSchema(entry.schema.value, baseline) : null;

  return (
    <li className="space-y-1 rounded-md border border-[#E5E7EB] p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm text-[#111827]">
          {entry.schema.ok ? shortSignature(entry.schema.value.functionSignature) : entry.selector}
        </span>
        <span className="font-mono text-gray-500">{entry.selector}</span>
        <StatusBadge comparison={comparison} />
      </div>

      {entry.schema.ok ? (
        <p className="text-gray-600">
          {entry.schema.value.operationName}
          {entry.schema.value.isProtected ? " · protected" : ""}
          {entry.schema.value.isGrantRevocable ? " · grant revocable" : " · grant not revocable"}
        </p>
      ) : (
        <Unavailable error={entry.schema.error} />
      )}

      <p className="text-gray-600">
        Whitelisted targets:{" "}
        {entry.targets.ok ? entry.targets.value.length : "unavailable"} · Hooks:{" "}
        {entry.hooks.ok ? entry.hooks.value.length : "unavailable"}
      </p>
      {entry.targets.ok && entry.targets.value.length > 0 && (
        <AddressList addresses={entry.targets.value} empty="" />
      )}
      {entry.hooks.ok && entry.hooks.value.length > 0 && (
        <AddressList addresses={entry.hooks.value} empty="" />
      )}
    </li>
  );
}

/* -------------------------------------------------------------------------- */
/*  Snapshot                                                                  */
/* -------------------------------------------------------------------------- */

function Snapshot({ summary }: { summary: GovernanceSummary }) {
  const reader = useGovernanceReader();

  const baselineQuery = useQuery({
    queryKey: ["bloxchain", "governance", "baseline"],
    queryFn: () => {
      if (!reader) throw new Error("Reader is not ready");
      return readBaseline(reader);
    },
    enabled: Boolean(reader),
    staleTime: Infinity,
    retry: 1,
  });
  const baseline = baselineQuery.data ?? null;

  const selectors = summary.selectors.ok ? summary.selectors.value : null;
  const detailsQuery = useQuery({
    queryKey: ["bloxchain", "governance", "functions", summary.account, selectors?.join(",")],
    queryFn: () => {
      if (!reader || !selectors) throw new Error("Function details inputs are not ready");
      return readFunctionDetails(reader, summary.account, summary.readAs, selectors);
    },
    enabled: Boolean(reader && selectors),
    retry: 1,
  });
  const functions = detailsQuery.data;

  // selector -> readable name: live schemas first, then the baseline.
  const names = useMemo(() => {
    const map = new Map<string, string>();
    baseline?.schemas.forEach((schema, selector) =>
      map.set(selector, shortSignature(schema.functionSignature)),
    );
    functions?.forEach((entry) => {
      if (entry.schema.ok) {
        map.set(entry.selector.toLowerCase(), shortSignature(entry.schema.value.functionSignature));
      }
    });
    return map;
  }, [baseline, functions]);

  const totals = functions
    ? whitelistTotals(functions.map((f) => ({ targets: f.targets.ok ? f.targets.value : [] })))
    : null;
  const removedSchemas =
    baseline && selectors ? missingSchemas(selectors, baseline) : [];

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <div className="flex flex-wrap gap-2">
          <Badge tone="good">Official BasicFactory clone</Badge>
          <Badge tone="neutral">Read-only</Badge>
        </div>
        <p className="text-xs text-gray-500">
          Gated views are read with the account&apos;s owner as the call sender (an eth_call
          &quot;from&quot; field only: nothing is signed, nothing is sent, no wallet is used).
          Sender: <AddressValue address={summary.readAs} />. Snapshot began at block{" "}
          {summary.startBlock.toString()}; reads are not atomic.
        </p>
      </div>

      <Row label="Owner">
        <AddressValue address={summary.owner} />
      </Row>
      <Field
        label="Broadcasters"
        field={summary.broadcasters}
        render={(list) => <AddressList addresses={list} empty="None registered" />}
      />
      <Field
        label="Recovery"
        field={summary.recovery}
        render={(a) => <AddressValue address={a} />}
      />
      <Field
        label="Timelock period"
        field={summary.timeLockSec}
        render={(s) => <span className="font-mono text-sm">{formatTimeLock(s)}</span>}
      />

      {/* Roles */}
      <div className="space-y-2">
        <SectionTitle>Roles</SectionTitle>
        {summary.roles.ok ? (
          <div className="space-y-2">
            {summary.roles.value.map((entry) => (
              <RoleCard key={entry.hash} entry={entry} baseline={baseline} names={names} />
            ))}
          </div>
        ) : (
          <Unavailable error={summary.roles.error} />
        )}
      </div>

      {/* Whitelist headline */}
      <div className="space-y-2">
        <SectionTitle>Target whitelist</SectionTitle>
        {detailsQuery.isFetching && !functions && (
          <p className="text-sm text-gray-600">Reading function schemas and whitelists...</p>
        )}
        {totals && (
          <p className="text-sm text-gray-700">
            {totals.pairs === 0
              ? "No external targets are whitelisted. Calls through GuardController to any external contract would revert TargetNotWhitelisted."
              : `${totals.pairs} whitelisted target${totals.pairs === 1 ? "" : "s"} across ${totals.selectorsWithTargets} function${totals.selectorsWithTargets === 1 ? "" : "s"}.`}
          </p>
        )}
        {detailsQuery.isError && (
          <div className="space-y-2">
            <p className="break-words text-sm text-red-700">
              Could not read function details: {errorMessage(detailsQuery.error)}
            </p>
            <button
              onClick={() => detailsQuery.refetch()}
              disabled={detailsQuery.isFetching}
              className="rounded-md border border-[#E5E7EB] px-4 py-2 text-sm text-[#111827] hover:bg-[#F3F4F6] disabled:opacity-50"
            >
              Retry
            </button>
          </div>
        )}
        <p className="text-xs text-gray-500">
          The account itself is always an allowed target, and native-ETH transfers ignore the
          whitelist; both still need a role grant.
        </p>
      </div>

      {/* Functions */}
      <div className="space-y-2">
        <SectionTitle>
          Registered functions{summary.selectors.ok ? ` (${summary.selectors.value.length})` : ""}
        </SectionTitle>
        {!summary.selectors.ok && <Unavailable error={summary.selectors.error} />}
        {functions && (
          <details>
            <summary className="cursor-pointer text-sm text-blue-700">Show all functions</summary>
            <ul className="mt-2 space-y-2">
              {functions.map((entry) => (
                <FunctionCard key={entry.selector} entry={entry} baseline={baseline} />
              ))}
            </ul>
          </details>
        )}
      </div>

      {/* Baseline */}
      <div className="space-y-1">
        <SectionTitle>Baseline</SectionTitle>
        {baselineQuery.isFetching && !baseline && (
          <p className="text-sm text-gray-600">Reading official default definitions...</p>
        )}
        {baselineQuery.isError && (
          <p className="text-sm text-amber-700">
            Baseline unavailable ({errorMessage(baselineQuery.error)}). Rows are not labelled
            default/custom; the values shown are still read live from the account.
          </p>
        )}
        {baseline && (
          <p className="text-xs text-gray-600">
            Compared with the official definition libraries (
            {baseline.sources.map((s) => `${s.name}: ${s.schemas} schemas, ${s.grants} grants`).join("; ")}
            ).
            {removedSchemas.length > 0 &&
              ` ${removedSchemas.length} baseline function(s) are no longer registered.`}
          </p>
        )}
      </div>

      {/* Operations */}
      <Field
        label="Operation types"
        field={summary.operationTypeCount}
        render={(n) => <span className="font-mono text-sm">{n}</span>}
      />
      <Field
        label="Pending transactions"
        field={summary.pending}
        render={(ids) =>
          ids.length === 0 ? (
            <span className="text-sm text-gray-500">None</span>
          ) : (
            <span className="font-mono text-sm">{ids.map((id) => id.toString()).join(", ")}</span>
          )
        }
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  The inspector                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Read-only governance inspector (Stage E1).
 *
 * Flow: input -> parseAddressInput -> readGovernanceSummary (gate, owner, roles,
 * grants, function list, pending) -> <Snapshot/> adds readFunctionDetails and
 * the baseline. It never touches the wallet connection, signs, or sends.
 */
export function GovernanceInspector() {
  const reader = useGovernanceReader();
  const [text, setText] = useState("");

  const address = parseAddressInput(text);
  const showInvalid = text.trim() !== "" && address === null;

  const query = useQuery({
    queryKey: ["bloxchain", "governance", "summary", address],
    queryFn: () => {
      if (!reader || !address) throw new Error("Governance inputs are not ready");
      return readGovernanceSummary(reader, address);
    },
    enabled: Boolean(reader && address),
    retry: 1,
  });

  const result = query.data;

  return (
    <section className="space-y-4 rounded-md border border-[#E5E7EB] bg-[#F8F9FB] p-6">
      <div>
        <h2 className="text-lg font-semibold text-[#111827]">Governance inspector</h2>
        <p className="mt-1 text-sm text-gray-600">
          Read-only. Shows who holds which role, what each role may do, which functions are
          registered and which targets are whitelisted.
        </p>
      </div>

      <div>
        <label htmlFor="governance-address" className="text-sm text-gray-600">
          Account address
        </label>
        <input
          id="governance-address"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="0x..."
          spellCheck={false}
          autoComplete="off"
          className="mt-1 block w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 font-mono text-sm text-[#111827]"
        />
        {showInvalid && (
          <p className="mt-1 text-sm text-red-700">
            Not a valid Ethereum address (a mixed-case address must have a correct checksum).
          </p>
        )}
      </div>

      {query.isFetching && address && <p className="text-sm text-gray-600">Reading from Sepolia...</p>}

      {query.isError && (
        <div className="space-y-2">
          <p className="break-words text-sm text-red-700">
            Could not read from Sepolia: {errorMessage(query.error)}
          </p>
          <button
            onClick={() => query.refetch()}
            disabled={query.isFetching}
            className="rounded-md border border-[#E5E7EB] px-4 py-2 text-sm text-[#111827] hover:bg-[#F3F4F6] disabled:opacity-50"
          >
            Retry
          </button>
        </div>
      )}

      {address && result?.kind === "not-clone" && (
        <div className="space-y-2">
          <Badge tone="bad">Not a Bloxchain clone</Badge>
          <p className="text-sm text-gray-600">
            The official BasicFactory has no record of minting this address, so nothing is read from it.
          </p>
        </div>
      )}

      {address && result?.kind === "clone-without-code" && (
        <div className="space-y-2">
          <Badge tone="bad">Inconsistent state</Badge>
          <p className="text-sm text-gray-600">
            The factory says it minted this address, but no code exists there.
          </p>
        </div>
      )}

      {address && result?.kind === "owner-unreadable" && (
        <div className="space-y-2">
          <Badge tone="bad">Owner unreadable</Badge>
          <p className="break-words text-sm text-gray-600">
            Gated data needs a role-holder call sender, which comes from owner(). That read failed:{" "}
            {result.error}
          </p>
        </div>
      )}

      {address && result?.kind === "ok" && <Snapshot summary={result.summary} />}
    </section>
  );
}
