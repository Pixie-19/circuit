// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GovernedDemoPanel } from "@/components/circuit/governed-demo-panel";
import { flowController } from "@/lib/circuit/flow-controller";
import { WalletBalance, WalletBalanceView } from "@/components/wallet/wallet-balance";
import { WalletConnect } from "@/components/wallet/wallet-connect";

/**
 * Hydration safety and initial wallet UI.
 *
 * The server never knows the wallet. React hydrates by rendering the browser's FIRST pass
 * with the server snapshot of `useSyncExternalStore`, and compares it with the server HTML.
 * `renderToString` uses that same server snapshot, so what it returns is what the browser's
 * first pass must produce. `hydrateRoot` then checks that pass against the server HTML and
 * reports a mismatch as a recoverable error. These tests run in jsdom with wagmi mocked:
 * no wallet, no network.
 */

const ADDRESS = "0xb2AC3Dd29a8013bf133635cCa3d8Db05b58a31cd";
const state = vi.hoisted(() => ({
  connection: {
    isConnected: false,
    address: undefined as string | undefined,
    chainId: undefined as number | undefined,
    chain: undefined as { name: string } | undefined,
    status: "disconnected" as string,
  },
  query: { data: undefined as bigint | undefined, isLoading: false, isError: false, error: null as Error | null },
}));

vi.mock("wagmi", () => ({
  useConfig: () => ({ id: "test-config" }),
  useConnection: () => state.connection,
  usePublicClient: () => undefined,
  useConnect: () => ({ mutate: vi.fn(), isPending: false, error: null }),
  useConnectors: () => [{ uid: "injected", name: "Injected" }],
  useDisconnect: () => ({ mutate: vi.fn(), isPending: false }),
  useSwitchChain: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ ...state.query, refetch: vi.fn() }),
}));

const connectedOnSepolia = { isConnected: true, address: ADDRESS, chainId: 11155111, chain: { name: "Sepolia" }, status: "connected" };
const connectedOnMainnet = { isConnected: true, address: ADDRESS, chainId: 1, chain: { name: "Ethereum" }, status: "connected" };
const disconnected = { isConnected: false, address: undefined, chainId: undefined, chain: undefined, status: "disconnected" };

beforeEach(() => {
  state.connection = disconnected;
  state.query = { data: undefined, isLoading: false, isError: false, error: null };
});

describe("hydration-safe rendering: the first render ignores the wallet", () => {
  it("WalletBalance renders the same (empty) first pass whatever the wallet state", () => {
    const outputs: string[] = [];
    for (const connection of [disconnected, connectedOnSepolia, connectedOnMainnet]) {
      state.connection = connection;
      state.query = { data: connection.isConnected ? BigInt("100000000000000000") : undefined, isLoading: false, isError: false, error: null };
      outputs.push(renderToString(createElement(WalletBalance)));
    }
    expect(outputs).toEqual(["", "", ""]);
  });

  it("WalletBalance's first pass shows no address and no balance, so there is no flash of incorrect wallet data", () => {
    state.connection = connectedOnSepolia;
    state.query = { data: BigInt("100000000000000000"), isLoading: false, isError: false, error: null };
    const html = renderToString(createElement(WalletBalance));
    expect(html).not.toContain("ETH");
    expect(html).not.toContain("Wallet Balance");
    expect(html).not.toContain(ADDRESS);
  });

  it("WalletConnect's first pass is identical whether or not a wallet is persisted, and shows a neutral message", () => {
    const outputs: string[] = [];
    for (const connection of [disconnected, connectedOnSepolia, connectedOnMainnet]) {
      state.connection = connection;
      outputs.push(renderToString(createElement(WalletConnect)));
    }
    expect(new Set(outputs).size).toBe(1);
    expect(outputs[0]).toContain("Loading wallet connection...");
    expect(outputs[0]).not.toContain(ADDRESS);
    expect(outputs[0]).not.toContain("Connect your wallet");
    expect(outputs[0]).not.toMatch(/Disconnect/);
  });

  it("both components use the same mounted guard (a server snapshot of false)", () => {
    for (const file of ["wallet-balance.tsx", "wallet-connect.tsx"]) {
      const source = readFileSync(join(process.cwd(), "components", "wallet", file), "utf8");
      expect(source).toMatch(/useSyncExternalStore\(\s*\(\) => \(\) => \{\},\s*\(\) => true,\s*\(\) => false,?\s*\)/);
    }
  });

  it("WalletBalance reads nothing before it has mounted", () => {
    const source = readFileSync(join(process.cwd(), "components", "wallet", "wallet-balance.tsx"), "utf8");
    expect(source).toMatch(/enabled:\s*mounted\s*&&/);
  });
});

describe("WalletBalanceView: meaningful content is not hidden after mount", () => {
  const view = (props: Partial<Parameters<typeof WalletBalanceView>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(WalletBalanceView, {
        isConnected: true,
        chainId: 11155111,
        isLoading: false,
        errorMessage: null,
        balance: undefined,
        onRefresh: () => {},
        ...props,
      }),
    );

  it("shows nothing when no wallet is connected", () => {
    expect(view({ isConnected: false })).toBe("");
  });

  it("asks for Sepolia when connected to another chain", () => {
    expect(view({ chainId: 1 })).toContain("Please connect to Ethereum Sepolia.");
    expect(view({ chainId: undefined })).toContain("Please connect to Ethereum Sepolia.");
  });

  it("shows the balance, the loading state and the error on Sepolia", () => {
    expect(view({ balance: BigInt("100000000000000000") })).toContain("0.100000 ETH");
    expect(view({ isLoading: true })).toContain("Fetching balance...");
    expect(view({ errorMessage: "rpc down" })).toContain("Failed to fetch balance: rpc down");
  });

  it("does not claim a balance it has not read", () => {
    const html = view({ balance: undefined, isLoading: true });
    expect(html).not.toContain("ETH");
    expect(html).toContain("Fetching balance...");
  });
});

/* -------------------------------------------------------------------------- */
/*  Client hydration: first render must match the server HTML                 */
/* -------------------------------------------------------------------------- */

const HYDRATION_ERROR = /hydration|did not match|recoverable error/i;

async function hydrate(element: ReactElement) {
  const html = renderToString(element);
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.appendChild(host);
  const consoleErrors: string[] = [];
  const recoverable: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    consoleErrors.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
  });
  let unmount = () => {};
  await act(async () => {
    const root = hydrateRoot(host, element, {
      onRecoverableError(error) {
        recoverable.push(error instanceof Error ? error.message : String(error));
      },
    });
    unmount = () => root.unmount();
  });
  spy.mockRestore();
  return { html, consoleErrors, recoverable, text: host.textContent ?? "", unmount };
}

describe("client hydration matches the server HTML", () => {
  it("hydrates a persisted Sepolia connection with no hydration error, then shows the wallet", async () => {
    state.connection = connectedOnSepolia;
    state.query = { data: BigInt("100000000000000000"), isLoading: false, isError: false, error: null };

    const balance = await hydrate(createElement(WalletBalance));
    const connect = await hydrate(createElement(WalletConnect));
    try {
      expect(balance.html).toBe("");
      expect(balance.html).not.toContain(ADDRESS);
      expect(balance.recoverable).toEqual([]);
      expect(balance.consoleErrors.filter((e) => HYDRATION_ERROR.test(e))).toEqual([]);
      // After mount the guard lifts and the real balance is shown. It is not left hidden.
      expect(balance.text).toContain("Wallet Balance");
      expect(balance.text).toContain("0.100000 ETH");
      expect(balance.text).toContain("Sepolia testnet balance");

      expect(connect.html).toContain("Loading wallet connection...");
      expect(connect.html).not.toContain(ADDRESS);
      expect(connect.recoverable).toEqual([]);
      expect(connect.consoleErrors.filter((e) => HYDRATION_ERROR.test(e))).toEqual([]);
      expect(connect.text).toContain(ADDRESS);
      expect(connect.text).toContain("Connected to Sepolia");
      expect(connect.text).toContain("Disconnect");
    } finally {
      balance.unmount();
      connect.unmount();
    }
  });

  it("hydrates the disconnected state, then shows the connect screen and no balance", async () => {
    state.connection = disconnected;
    const balance = await hydrate(createElement(WalletBalance));
    const connect = await hydrate(createElement(WalletConnect));
    try {
      expect(balance.recoverable).toEqual([]);
      expect(connect.recoverable).toEqual([]);
      expect(balance.text).toBe("");
      expect(connect.text).toContain("Connect your wallet");
      expect(connect.text).not.toContain(ADDRESS);
      expect(connect.text).not.toContain("Disconnect");
    } finally {
      balance.unmount();
      connect.unmount();
    }
  });

  it("hydrates the governed panel without inventing chain facts or a fee", async () => {
    const refresh = vi.spyOn(flowController, "refresh").mockResolvedValue(undefined);
    state.connection = disconnected;
    const panel = await hydrate(createElement(GovernedDemoPanel));
    try {
      expect(panel.recoverable).toEqual([]);
      expect(panel.consoleErrors.filter((e) => HYDRATION_ERROR.test(e))).toEqual([]);
      for (const text of [panel.html, panel.text]) {
        expect(text).not.toMatch(/has a pending transaction/i);
        expect(text).not.toMatch(/Unavailable/);
        expect(text).not.toMatch(/maximum fee 0 wei/i);
        expect(text).not.toMatch(/\b0 wei\b/);
      }
      expect(panel.html).toMatch(/Not checked yet/);
      expect(panel.text).toMatch(/Not checked yet/);
      // No chain read has happened, so no gas estimate and no maximum fee are shown.
      expect(panel.text).not.toMatch(/estimate \d/);
      expect(panel.text).toMatch(/no network fee has been read/i);
      expect(refresh).toHaveBeenCalled();
    } finally {
      panel.unmount();
      refresh.mockRestore();
    }
  });
});
