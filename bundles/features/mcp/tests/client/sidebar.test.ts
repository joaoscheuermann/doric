// The MCP pane as the Project view's sidebar mounts it: the group the client
// part registers in the layout's stack (`layout.stack/v2`), the rows of the
// current Project's servers over `mcp/v1.watch`, and the dialogs the reader
// adds, edits, removes and signs in to a server through.
//
// The part is driven only through `activate`: the pane it registers names the
// elements `ui/v1` defines, and this file mounts those elements the way the
// layout does (the header element and the rows element of the open pane), with
// every window contract answered by a double keyed by contract ID and the
// host contracts `mcp/v1` and `secrets/v1` answered over Connect (their
// `McpService` and `SecretsService`, slice S65c) by a fake `HostClients`,
// the answers written in today's shapes and converted by the host's codec.
// What is asserted is what the reader sees — roles, accessible names, text —
// and the contract calls the window makes, with the scope it makes them in.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';

import {
  type CallScope,
  type ClientContext,
  ContractError,
  type CredentialDescription,
  type Services,
} from 'bundle/contracts';
import {
  type CreateRequest as CreateSecretRequest,
  SecretsService,
} from 'bundle/contracts/gen/doric/secrets/v1/secrets_pb.js';
import type { ReactElementInstance } from 'desktop/ui';
import { Window } from 'happy-dom';

import { McpService } from '../../src/contracts/gen/doric/mcp/v1/mcp_pb.js';
import type {
  McpServerInput,
  McpServerView,
} from '../../src/contracts/index.js';
import { serverInputOf, serverViewMessageOf } from '../../src/host/codec.js';
import {
  connectFailure,
  fakeHostClients,
  isDescService,
  type Opening,
  scopeOf,
  streamOf,
} from './support/connect.js';

const window = new Window({ url: 'http://localhost/' });
const globals = globalThis as unknown as Record<string, unknown>;
const installed = [
  'window',
  'document',
  'navigator',
  'location',
  'HTMLElement',
  'HTMLIFrameElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLButtonElement',
  'SVGElement',
  'ShadowRoot',
  'DocumentFragment',
  'Text',
  'Node',
  'Element',
  'Event',
  'CustomEvent',
  'KeyboardEvent',
  'MouseEvent',
  'PointerEvent',
  'FocusEvent',
  'InputEvent',
  'UIEvent',
  'customElements',
  'MutationObserver',
  'ResizeObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'matchMedia',
] as const;

let act: (callback: () => void | Promise<void>) => Promise<void>;
let createRoot: typeof import('react-dom/client')['createRoot'];
let createElement: typeof import('react')['createElement'];
let Toaster: typeof import('desktop/ui/sonner')['Toaster'];
let toast: typeof import('desktop/ui/sonner')['toast'];
let activate: typeof import('../../src/client/index.js')['activate'];
let mcpPane: typeof import('../../src/client/index.js')['mcpPane'];
let McpV1: typeof import('../../src/contracts/index.js')['McpV1'];

before(async () => {
  for (const name of installed) {
    const value = window[name as keyof Window] as unknown;
    Object.defineProperty(globalThis, name, {
      configurable: true,
      // Window functions (`getComputedStyle`, `requestAnimationFrame`) need
      // their window as `this`; constructors are installed as they are.
      value:
        typeof value === 'function' && /^[a-z]/.test(name)
          ? (value as (...args: unknown[]) => unknown).bind(window)
          : value,
      writable: true,
    });
  }
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  ({ act, createElement } = await import('react'));
  ({ createRoot } = await import('react-dom/client'));
  ({ Toaster, toast } = await import('desktop/ui/sonner'));

  ({ activate, mcpPane } = await import('../../src/client/index.js'));
  ({ McpV1 } = await import('../../src/contracts/index.js'));
});

after(async () => {
  await window.happyDOM.abort();
  await window.happyDOM.close();
});

// ---------------------------------------------------------------------------
// Fixtures

const linear: McpServerView = {
  id: 's1',
  projectId: 'p1',
  name: 'Linear',
  enabled: true,
  transport: {
    kind: 'http',
    url: 'https://mcp.linear.app/mcp',
    headers: [{ name: 'Authorization', credentialId: 'c1' }],
  },
  status: { state: 'connected' },
  signedIn: true,
  tools: [
    { name: 'list_issues', description: 'List the issues of a team.' },
    { name: 'create_issue', description: 'Create an issue in a team.' },
    { name: 'get_issue' },
  ],
  skills: [
    {
      uri: 'skill://triage/SKILL.md',
      name: 'triage',
      description: 'Sort new issues by team.',
    },
    {
      uri: 'skill://release-notes/SKILL.md',
      name: 'release-notes',
      description: 'Draft release notes from closed issues.',
    },
  ],
};

const files: McpServerView = {
  id: 's2',
  projectId: 'p1',
  name: 'Files',
  enabled: true,
  transport: {
    kind: 'stdio',
    command: 'npx',
    args: ['-y', '@mcp/files'],
    cwd: '/workspace',
    env: [{ name: 'LOG_LEVEL', value: 'debug' }],
  },
  status: { state: 'idle' },
  signedIn: false,
  tools: [],
  skills: [],
};

const sentry: McpServerView = {
  id: 's3',
  projectId: 'p2',
  name: 'Sentry',
  enabled: false,
  transport: { kind: 'http', url: 'https://mcp.sentry.dev/mcp', headers: [] },
  status: { state: 'disabled' },
  signedIn: false,
  tools: [{ name: 'find_errors' }, { name: 'get_event' }],
  skills: [],
};

/** An http server that asks for a sign-in before it connects. */
const notion: McpServerView = {
  id: 's4',
  projectId: 'p1',
  name: 'Notion',
  enabled: true,
  transport: { kind: 'http', url: 'https://mcp.notion.com/mcp', headers: [] },
  status: { state: 'needs-sign-in' },
  signedIn: false,
  tools: [],
  skills: [],
};

const credentials: readonly CredentialDescription[] = [
  { id: 'c1', kind: 'API_TOKEN', name: 'Linear token', hasSecret: true },
  { id: 'c2', kind: 'API_TOKEN', name: 'GitHub token', hasSecret: true },
];

const authorizeUrl = 'https://mcp.notion.com/authorize?state=abc';

// ---------------------------------------------------------------------------
// The host: one double per contract the part reaches, keyed by contract ID.

interface Recorded {
  readonly method: string;
  readonly scope: CallScope | undefined;
  readonly input?: unknown;
}

/**
 * One opening of `McpService.Watch`: its scope, an observer that sends the
 * servers (today's views, written by the host's codec) or ends the stream
 * with an error, and whether the window cancelled it.
 */
interface WatchRecord {
  readonly scope: CallScope | undefined;
  readonly listener: unknown;
  readonly disposed: boolean;
}

type Answer = (input: unknown) => Promise<unknown>;

interface HostOptions {
  readonly project?: { readonly id: string; readonly name: string };
  readonly mcp?: Partial<
    Record<'create' | 'update' | 'remove' | 'signIn' | 'finishSignIn', Answer>
  >;
  /** Answers `secrets/v1.create` instead of storing at once. */
  readonly createSecret?: Answer;
  /** Whether the system browser opens (default) or fails to. */
  readonly browserOpens?: boolean;
}

const createHost = (options: HostOptions = {}) => {
  let project = options.project;
  const selectionListeners = new Set<() => void>();
  const panes: unknown[] = [];
  const defined = new Map<string, new () => ReactElementInstance>();
  const calls: Recorded[] = [];
  const secretsCreated: unknown[] = [];
  /** The sign-in's steps across contracts, in the order the window took them. */
  const steps: string[] = [];

  // `workspace.selection/v1`: the selected ids, a fresh object on every
  // read, so the cases prove the part follows the Project's id, not the object.
  const selection = {
    current: () =>
      project === undefined ? {} : { projectId: project.id, threadId: 't1' },
    subscribe: (listener: () => void) => {
      selectionListeners.add(listener);
      return { dispose: () => selectionListeners.delete(listener) };
    },
  };

  const stack = {
    register: (pane: unknown) => {
      panes.push(pane);
      return {
        dispose: () => {
          const index = panes.indexOf(pane);
          if (index >= 0) panes.splice(index, 1);
        },
      };
    },
  };

  const ui = {
    define: (tag: string, element: new () => ReactElementInstance) => {
      defined.set(tag, element);
      return { dispose: () => defined.delete(tag) };
    },
    create: () => ({}),
    dispose: () => undefined,
  };

  const viewOf = (input: unknown, scope: CallScope | undefined) => ({
    ...(input as McpServerInput),
    id: 's-new',
    projectId: scope?.projectId ?? 'p1',
    status: { state: 'idle' },
    signedIn: false,
    tools: [],
    skills: [],
  });

  const mcpFor = (scope: CallScope | undefined) => {
    const record =
      (method: keyof NonNullable<HostOptions['mcp']>) =>
      async (input: unknown): Promise<unknown> => {
        calls.push({ method, scope, input });
        if (method === 'signIn' || method === 'finishSignIn') {
          steps.push(`${method} ${(input as { id: string }).id}`);
        }
        const answer = options.mcp?.[method];
        if (answer !== undefined) return answer(input);
        switch (method) {
          case 'create':
          case 'update':
            return viewOf(input, scope);
          case 'remove':
            return undefined;
          case 'signIn':
            return { url: authorizeUrl };
          case 'finishSignIn':
            return {
              ...notion,
              status: { state: 'connected' },
              signedIn: true,
            };
        }
      };

    return {
      list: async () => {
        calls.push({ method: 'list', scope });
        return [];
      },
      create: record('create'),
      update: record('update'),
      remove: record('remove'),
      signIn: record('signIn'),
      finishSignIn: record('finishSignIn'),
    };
  };

  const secrets = {
    list: async () => credentials,
    create: async (input: {
      readonly name: string;
      readonly kind: string;
    }): Promise<unknown> => {
      secretsCreated.push(input);
      if (options.createSecret !== undefined) {
        return options.createSecret(input);
      }
      return {
        id: 'c-new',
        kind: input.kind,
        name: input.name,
        hasSecret: true,
      };
    },
  };

  const browser = {
    open: async (url: string) => {
      steps.push(`open ${url}`);
      if (options.browserOpens === false) {
        throw new ContractError('unavailable', 'No browser opened.');
      }
    },
  };

  const connection = {
    status: () => 'connected' as const,
    subscribe: () => ({ dispose: () => undefined }),
  };

  const apiOf = (id: string): unknown => {
    switch (id) {
      case 'workspace.selection/v1':
        return selection;
      case 'layout.stack/v2':
        return stack;
      case 'ui/v1':
        return ui;
      case 'doric.browser/v1':
        return browser;
      case 'doric.connection/v1':
        return connection;
      default:
        return undefined;
    }
  };

  const idOf = (contract: unknown): string =>
    (contract as { readonly id?: string }).id ?? '';

  /** Runs `answer`; a failure fails the call as the host sends it. */
  const answered = async <T>(answer: () => Promise<T>): Promise<T> => {
    try {
      return await answer();
    } catch (error) {
      throw connectFailure(error);
    }
  };

  const watchStream = streamOf<unknown, unknown>();
  const watchRecords = new WeakMap<Opening<unknown, unknown>, WatchRecord>();
  const watchOf = (opening: Opening<unknown, unknown>): WatchRecord => {
    let watch = watchRecords.get(opening);
    if (watch === undefined) {
      watch = {
        scope: opening.scope,
        listener: {
          next: (servers: readonly McpServerView[]) =>
            opening.push({ servers: servers.map(serverViewMessageOf) }),
          end: (error?: unknown) =>
            opening.end(
              error === undefined ? undefined : connectFailure(error),
            ),
        },
        get disposed() {
          return opening.closed;
        },
      };
      watchRecords.set(opening, watch);
    }
    return watch;
  };

  // `mcp/v1` and `secrets/v1` over Connect: each request read back as
  // today's input (`serverInputOf`), each answer written as the wire's
  // (`serverViewMessageOf`).
  const { hostClients } = fakeHostClients((router) => {
    router.service(McpService, {
      list: (_request, context) =>
        answered(async () => {
          await mcpFor(scopeOf(context)).list();
          return { servers: [] };
        }),
      create: ({ mcpServerInput }, context) =>
        answered(async () => ({
          mcpServerView: serverViewMessageOf(
            (await mcpFor(scopeOf(context)).create(
              serverInputOf(mcpServerInput, 'Create'),
            )) as McpServerView,
          ),
        })),
      update: ({ id, mcpServerInput }, context) =>
        answered(async () => ({
          mcpServerView: serverViewMessageOf(
            (await mcpFor(scopeOf(context)).update({
              id,
              ...serverInputOf(mcpServerInput, 'Update'),
            })) as McpServerView,
          ),
        })),
      remove: ({ id }, context) =>
        answered(async () => {
          await mcpFor(scopeOf(context)).remove({ id });
          return {};
        }),
      signIn: ({ id }, context) =>
        answered(
          async () =>
            (await mcpFor(scopeOf(context)).signIn({ id })) as {
              readonly url: string;
            },
        ),
      finishSignIn: ({ id }, context) =>
        answered(async () => ({
          mcpServerView: serverViewMessageOf(
            (await mcpFor(scopeOf(context)).finishSignIn({
              id,
            })) as McpServerView,
          ),
        })),
      watch: (request, context) =>
        watchStream.serve(request, context) as AsyncIterable<never>,
    });
    router.service(SecretsService, {
      list: () =>
        answered(async () => ({ credentials: [...(await secrets.list())] })),
      create: (request: CreateSecretRequest) =>
        answered(async () => ({
          credentialDescription: (await secrets.create({
            kind: request.kind,
            name: request.name,
            ...(request.username === undefined
              ? {}
              : { username: request.username }),
            ...(request.email === undefined ? {} : { email: request.email }),
            ...(request.secret === undefined ? {} : { secret: request.secret }),
          })) as CredentialDescription,
        })),
    });
  });

  const services = {
    provide: () => ({ dispose: () => undefined }),
    use: (contract: unknown, scope?: CallScope) => {
      if (isDescService(contract)) {
        return hostClients
          .part('mcp')
          .use(contract, scope === undefined ? undefined : { scope });
      }
      const api = apiOf(idOf(contract));
      if (api === undefined) {
        throw new ContractError(
          'unavailable',
          `No provider for ${idOf(contract)}.`,
        );
      }
      return api;
    },
    whenAvailable: (
      contract: unknown,
      callback: (api: unknown, provider: unknown) => unknown,
    ) => {
      const api = apiOf(idOf(contract));
      if (api === undefined) return { dispose: () => undefined };
      const cleanup = callback(api, { bundleId: 'probe', version: '1.0.0' });
      return {
        dispose: () => {
          if (typeof cleanup === 'function') (cleanup as () => void)();
        },
      };
    },
  } as unknown as Services;

  /** Selects another Project and tells the subscribers, as `workspace.selection/v1` does. */
  const select = async (next: HostOptions['project']): Promise<void> => {
    project = next;
    await act(() => {
      for (const listener of [...selectionListeners]) listener();
    });
  };

  return {
    calls,
    defined,
    panes,
    secretsCreated,
    select,
    services,
    steps,
    /** Every `McpService.Watch` opening, in order. */
    get watches(): readonly WatchRecord[] {
      return watchStream.openings.map(watchOf);
    },
  };
};

type Host = ReturnType<typeof createHost>;

// ---------------------------------------------------------------------------
// The pane as the layout mounts it

const settle = async (rounds = 5): Promise<void> => {
  for (let round = 0; round < rounds; round += 1) {
    await act(() => new Promise<void>((done) => setTimeout(done, 0)));
  }
};

/** Settles until `ready` holds, failing with `message` after `ms`. */
const waitFor = async (
  ready: () => boolean,
  message: string,
  ms = 2000,
): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) assert.fail(message);
    await act(() => new Promise<void>((done) => setTimeout(done, 10)));
  }
};

let probe = 0;

/** Mounts one element `ui/v1` was given, under a fresh name of its own. */
const mountElement = (
  host: Host,
  tag: string | undefined,
  parent: HTMLElement,
): ReactElementInstance => {
  assert.ok(tag !== undefined, 'The pane names no element.');
  const Defined = host.defined.get(tag);
  assert.ok(Defined !== undefined, `ui/v1 was never given <${tag}>.`);
  const name = `mcp-probe-${probe++}`;
  // A subclass per mount: a constructor is registered under one name only.
  window.customElements.define(name, class extends Defined {} as never);
  const element = window.document.createElement(
    name,
  ) as unknown as ReactElementInstance;
  element.services = host.services;
  parent.appendChild(element);
  return element;
};

interface OpenPane {
  readonly header: HTMLElement;
  /** The rows element mounted now. */
  readonly rows: HTMLElement;
  /** Collapses the pane and opens it again: a new rows element, as the layout mounts it. */
  reopen(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Activates the part and mounts what the layout draws for its open pane: the
 * header element and the rows element, plus the window's one `Toaster` the
 * layout's frame carries.
 */
const openPane = async (host: Host): Promise<OpenPane> => {
  const cleanup = await activate({ services: host.services } as ClientContext);
  const pane = host.panes[0] as {
    readonly tag?: string;
    readonly headerTag?: string;
  };
  assert.ok(pane !== undefined, 'No pane was registered.');

  const body = window.document.body as unknown as HTMLElement;
  const toasts = window.document.createElement('div') as unknown as HTMLElement;
  const headerSlot = window.document.createElement(
    'header',
  ) as unknown as HTMLElement;
  const panel = window.document.createElement(
    'section',
  ) as unknown as HTMLElement;
  body.append(toasts, headerSlot, panel);

  const toaster = createRoot(toasts);
  let header: ReactElementInstance | undefined;
  let rows: ReactElementInstance | undefined;
  await act(() => {
    toaster.render(createElement(Toaster));
    header = mountElement(host, pane.headerTag, headerSlot);
    rows = mountElement(host, pane.tag, panel);
  });
  await settle();

  return {
    header: header as unknown as HTMLElement,
    get rows() {
      return rows as unknown as HTMLElement;
    },
    reopen: async () => {
      // The layout drops a collapsed pane's element; it is disposed after
      // the task that removed it.
      await act(() => {
        rows?.remove();
      });
      await settle();
      await act(() => {
        rows = mountElement(host, pane.tag, panel);
      });
      await settle();
    },
    close: async () => {
      await act(() => {
        // The toasts outlive a Toaster; the next test's starts with none.
        toast.dismiss();
        header?.dispose();
        rows?.dispose();
        toaster.unmount();
      });
      if (typeof cleanup === 'function') await cleanup();
      body.replaceChildren();
    },
  };
};

// ---------------------------------------------------------------------------
// Reading the window as the reader does

const normalized = (text: string | null | undefined): string =>
  (text ?? '').replace(/\s+/g, ' ').trim();

const byId = (id: string): Element | null =>
  window.document.getElementById(id) as unknown as Element | null;

/** The accessible name: `aria-labelledby`, `aria-label`, labels, then content. */
const nameOf = (element: Element): string => {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy !== null) {
    return normalized(
      labelledBy
        .split(/\s+/)
        .map((id) => byId(id)?.textContent ?? '')
        .join(' '),
    );
  }
  const label = element.getAttribute('aria-label');
  if (label !== null) return normalized(label);
  return normalized(element.textContent);
};

/** Every name a form control is labelled with. */
const labelsOf = (control: Element): string[] => {
  const names: string[] = [];
  const labelledBy = control.getAttribute('aria-labelledby');
  if (labelledBy !== null) names.push(nameOf(control));
  const label = control.getAttribute('aria-label');
  if (label !== null) names.push(normalized(label));
  const id = control.getAttribute('id');
  if (id !== null && id !== '') {
    for (const element of window.document.querySelectorAll('label')) {
      if ((element as unknown as HTMLLabelElement).htmlFor === id) {
        names.push(normalized(element.textContent));
      }
    }
  }
  const wrapping = control.closest('label');
  if (wrapping !== null) names.push(normalized(wrapping.textContent));
  return names;
};

const controls =
  'input, textarea, select, button, [role="combobox"], [role="checkbox"], [role="textbox"]';

/** The form controls under `root` labelled `label`, in document order. */
const controlsLabelled = (root: Element, label: string): HTMLElement[] =>
  [...root.querySelectorAll(controls)].filter((control) =>
    labelsOf(control as unknown as Element).includes(label),
  ) as unknown as HTMLElement[];

/** The first form control under `root` labelled `label`. */
const controlLabelled = (root: Element, label: string): HTMLElement => {
  const [control] = controlsLabelled(root, label);
  assert.ok(control !== undefined, `No control labelled "${label}".`);
  return control;
};

const buttonsOf = (root: Element): Element[] =>
  [...root.querySelectorAll('button, [role="button"]')] as unknown as Element[];

const findButton = (root: Element, name: string): HTMLElement | undefined =>
  buttonsOf(root).find((button) => nameOf(button) === name) as
    | HTMLElement
    | undefined;

const buttonNamed = (root: Element, name: string): HTMLElement => {
  const button = findButton(root, name);
  assert.ok(
    button !== undefined,
    `No button named "${name}"; there are: ${buttonsOf(root)
      .map(nameOf)
      .join(' | ')}.`,
  );
  return button;
};

const dialogs = (): Element[] =>
  [
    ...window.document.querySelectorAll(
      '[role="dialog"], [role="alertdialog"]',
    ),
  ] as unknown as Element[];

/** The open dialog named `name`, once it is drawn. */
const dialogNamed = async (
  name: string,
  role: 'dialog' | 'alertdialog' = 'dialog',
): Promise<HTMLElement> => {
  const find = () =>
    dialogs().find(
      (dialog) =>
        dialog.getAttribute('role') === role && nameOf(dialog) === name,
    );
  await waitFor(
    () => find() !== undefined,
    `No ${role} named "${name}"; open: ${dialogs().map(nameOf).join(' | ')}.`,
  );
  return find() as unknown as HTMLElement;
};

/**
 * The `fieldset` (by its legend) or `group` (by its name) named `name`
 * under `root`, if there is one.
 */
const findGroup = (root: Element, name: string): HTMLElement | undefined => {
  const groups = [
    ...root.querySelectorAll('fieldset, [role="group"]'),
  ] as unknown as Element[];
  const group = groups.find((candidate) => {
    if (candidate.tagName === 'FIELDSET') {
      const legend = candidate.querySelector('legend');
      if (legend !== null && normalized(legend.textContent) === name) {
        return true;
      }
    }
    return (
      (candidate.hasAttribute('aria-label') ||
        candidate.hasAttribute('aria-labelledby')) &&
      nameOf(candidate) === name
    );
  });
  return group as unknown as HTMLElement | undefined;
};

/** A `fieldset` (by its legend) or a `group` (by its name) named `name`. */
const groupNamed = (root: Element, name: string): HTMLElement => {
  const group = findGroup(root, name);
  assert.ok(group !== undefined, `No group named "${name}".`);
  return group;
};

/** Whether `first` comes before `second` in document order. */
const precedes = (first: Element, second: Element): boolean =>
  // Node.DOCUMENT_POSITION_FOLLOWING
  (first.compareDocumentPosition(second as unknown as Node) & 4) !== 0;

/** Whether the `class` of `element` holds `name`. */
const hasClass = (element: Element | null, name: string): boolean =>
  (element?.getAttribute('class') ?? '').split(/\s+/).includes(name);

/** The classes of `classes` that `element` does not carry. */
const missingClasses = (element: Element, classes: string): string[] =>
  classes
    .split(/\s+/)
    .filter((name) => name !== '' && !element.classList.contains(name));

/**
 * The Thread row's hover reveal, on the menu item (design:
 * docs/designs/sidebar-alignment.md §9.5).
 */
const ON_HOVER =
  'pointer-events-none opacity-0 after:inset-0 group-hover/menu-item:pointer-events-auto group-hover/menu-item:opacity-100 group-has-[:focus-visible]/menu-item:pointer-events-auto group-has-[:focus-visible]/menu-item:opacity-100';

/** The action outline (spec §11, T-5.10). */
const ACTION_OUTLINE =
  'focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-[var(--sidebar-ring)]';
/** A row action's paper hover square and outline (spec §11, T-5.10). */
const ACTION_STATES = `hover:bg-[var(--paper-ghost-pressed)] ${ACTION_OUTLINE}`;

/** The pane's rows: the top-level list items of the rows element. */
const rowsOf = (pane: OpenPane): HTMLElement[] =>
  (
    [
      ...pane.rows.querySelectorAll('li, [role="listitem"]'),
    ] as unknown as HTMLElement[]
  ).filter((item) => {
    const outer = item.parentElement?.closest('li, [role="listitem"]');
    return outer == null || !pane.rows.contains(outer);
  });

const rowNamed = (pane: OpenPane, name: string): HTMLElement => {
  const row = rowsOf(pane).find((item) =>
    normalized(item.textContent).includes(name),
  );
  assert.ok(row !== undefined, `No row for "${name}".`);
  return row;
};

/** The one-line button a row is drawn as: the Screens pane's menu button. */
const rowButton = (pane: OpenPane, name: string): HTMLElement => {
  const button = rowNamed(pane, name).querySelector(
    '[data-slot="sidebar-menu-button"]',
  ) as unknown as HTMLElement | null;
  assert.ok(button !== null, `The row for "${name}" has no menu button.`);
  return button;
};

const isDisabled = (control: HTMLElement): boolean =>
  (control as unknown as HTMLButtonElement).disabled ||
  control.getAttribute('aria-disabled') === 'true';

/** The column headers of the table under `root`, as their text reads. */
const columnsOf = (root: Element): string[] =>
  [...root.querySelectorAll('th')].map((cell) => normalized(cell.textContent));

/** The text of the body of the table under `root`. */
const tableBodyOf = (root: Element): string => {
  const body = root.querySelector('tbody');
  assert.ok(body !== null, 'The table has no body.');
  return normalized(body.textContent);
};

const toastsOf = (): string[] =>
  [...window.document.querySelectorAll('[data-sonner-toast]')].map((toast) =>
    normalized(toast.textContent),
  );

// ---------------------------------------------------------------------------
// Acting as the reader does

const click = async (element: HTMLElement): Promise<void> => {
  await act(() => element.click());
  await settle();
};

/** Types `value` into a text field, replacing what it held. */
const type = async (control: HTMLElement, value: string): Promise<void> => {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(control),
    'value',
  )?.set;
  assert.ok(setter !== undefined, 'The control takes no typed text.');
  await act(() => {
    setter.call(control, value);
    control.dispatchEvent(
      new window.Event('input', { bubbles: true }) as never,
    );
  });
  await settle();
};

const fieldValue = (control: HTMLElement): string =>
  (control as unknown as HTMLInputElement).value;

const press = (element: HTMLElement): void => {
  const init = {
    bubbles: true,
    cancelable: true,
    button: 0,
    pointerId: 1,
    pointerType: 'mouse',
  };
  element.dispatchEvent(new window.PointerEvent('pointerdown', init) as never);
  element.dispatchEvent(new window.MouseEvent('mousedown', init) as never);
  element.dispatchEvent(new window.PointerEvent('pointerup', init) as never);
  element.dispatchEvent(new window.MouseEvent('mouseup', init) as never);
  element.click();
};

/** Presses the transport `name` in the dialog's Transport toggle group. */
const pickTransport = async (
  dialog: HTMLElement,
  name: 'HTTP' | 'stdio',
): Promise<void> => {
  const toggle = buttonNamed(groupNamed(dialog, 'Transport'), name);
  await act(() => press(toggle));
  await settle();
  assert.equal(
    toggle.getAttribute('aria-pressed'),
    'true',
    `The ${name} transport is not pressed.`,
  );
};

/**
 * The credential name the read-only Credential field under `root` shows, or
 * '' while there is none (so it can be waited for).
 */
const credentialShown = (root: Element): string => {
  const [control] = controlsLabelled(root, 'Credential');
  return control === undefined ? '' : fieldValue(control);
};

/**
 * Presses a menu's `trigger`, picks its item named `name` (a menu item or a
 * radio item) and answers the names of every item it offered.
 */
const pickMenuItem = async (
  trigger: HTMLElement,
  name: string,
): Promise<string[]> => {
  await act(() => press(trigger));
  const items = () =>
    [
      ...window.document.querySelectorAll(
        '[role="menuitem"], [role="menuitemradio"]',
      ),
    ] as unknown as HTMLElement[];
  await waitFor(() => items().length > 0, 'The menu opened no items.');
  const offered = items().map((item) => normalized(item.textContent));
  const match = items().find((item) => normalized(item.textContent) === name);
  assert.ok(
    match !== undefined,
    `No menu item "${name}" in ${offered.join(' | ')}.`,
  );
  await act(() => press(match));
  await settle(10);
  return offered;
};

/** Whether the key icon of the credential button under `root` is tinted. */
const keyTinted = (root: Element): boolean =>
  hasClass(
    controlLabelled(root, 'Choose a credential').querySelector('svg'),
    'text-primary',
  );

/** The cells' text of each row in the body of the table under `root`. */
const tableRowsOf = (root: Element): string[][] =>
  [...root.querySelectorAll('tbody tr')].map((row) =>
    [...row.querySelectorAll('td')].map((cell) => normalized(cell.textContent)),
  );

/** The `placeholder` of the control under `root` labelled `label`. */
const placeholderOf = (root: Element, label: string): string | null =>
  controlLabelled(root, label).getAttribute('placeholder');

/** The description under the field of the control labelled `label`, if any. */
const descriptionOf = (root: Element, label: string): string =>
  normalized(
    controlLabelled(root, label)
      .closest('[data-slot="field"]')
      ?.querySelector('[data-slot="field-description"]')?.textContent,
  );

const commandQuoteMessage =
  'Close the open quote, or end the line with a character after "\\".';

const isChecked = (control: HTMLElement): boolean =>
  control.tagName === 'INPUT'
    ? (control as unknown as HTMLInputElement).checked
    : control.getAttribute('aria-checked') === 'true';

const setChecked = async (
  control: HTMLElement,
  checked: boolean,
): Promise<void> => {
  if (isChecked(control) !== checked) await click(control);
  assert.equal(isChecked(control), checked);
};

/** Whether `control` sits in its dialog's footer. */
const inFooter = (control: Element): boolean =>
  control.closest('[data-slot="dialog-footer"]') !== null;

/** The `aria-checked` of the switch in `dialog`'s footer, or null without one. */
const footerSwitchState = (dialog: Element): string | null =>
  dialog
    .querySelector('[data-slot="dialog-footer"] [role="switch"]')
    ?.getAttribute('aria-checked') ?? null;

/** Hands `servers` to a watch's listener, a function or an observer. */
const emit = async (
  watch: WatchRecord,
  servers: readonly McpServerView[],
): Promise<void> => {
  await act(() => {
    const listener = watch.listener as
      | ((servers: readonly McpServerView[]) => void)
      | { next?: (servers: readonly McpServerView[]) => void };
    if (typeof listener === 'function') listener(servers);
    else listener.next?.(servers);
  });
  await settle();
};

/** The live watch of `projectId`, once the pane has opened it. */
const watchOf = async (host: Host, projectId: string): Promise<WatchRecord> => {
  const find = () =>
    host.watches.find(
      (watch) => watch.scope?.projectId === projectId && !watch.disposed,
    );
  await waitFor(
    () => find() !== undefined,
    `mcp/v1.watch was never opened for ${projectId}.`,
  );
  return find() as WatchRecord;
};

/** Opens the pane on p1 with `servers` delivered by its watch. */
const paneWith = async (
  servers: readonly McpServerView[],
  options: HostOptions = {},
): Promise<{ host: Host; pane: OpenPane }> => {
  const host = createHost({
    project: { id: 'p1', name: 'Doric' },
    ...options,
  });
  const pane = await openPane(host);
  await emit(await watchOf(host, 'p1'), servers);
  return { host, pane };
};

const callsOf = (host: Host, method: string): Recorded[] =>
  host.calls.filter((call) => call.method === method);

/** An answer the test settles when it chooses. */
const deferred = <T>() => {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

/** `finishSignIn` answers, one per call, each settled by the test. */
const finishes = () => {
  const answers: ReturnType<typeof deferred<unknown>>[] = [];
  return {
    answers,
    answer: (): Promise<unknown> => {
      const answer = deferred<unknown>();
      answers.push(answer);
      return answer.promise;
    },
  };
};

const signedIn: McpServerView = {
  ...notion,
  status: { state: 'connected' },
  signedIn: true,
};

/** What the host answers a sign-in a newer `signIn` replaced. */
const replaced = () =>
  new ContractError('mcp_signin_aborted', 'The MCP sign-in was cancelled.');

// ---------------------------------------------------------------------------
// W1

test('W1 activating with a stack registers the MCP pane once', async () => {
  assert.equal(McpV1.id, 'mcp/v1');
  const host = createHost({ project: { id: 'p1', name: 'Doric' } });
  const cleanup = await activate({ services: host.services } as ClientContext);

  try {
    assert.deepEqual(host.panes, [
      {
        id: 'mcp-sidebar',
        order: 20,
        title: 'MCP',
        tag: 'mcp-sidebar',
        headerTag: 'mcp-group-action',
        collapsible: true,
        initiallyOpen: false,
      },
    ]);
    assert.deepEqual(host.panes[0], mcpPane);
    // The pane's elements are the ones the part defines.
    assert.ok(host.defined.has('mcp-sidebar'), 'mcp-sidebar is not defined.');
    assert.ok(
      host.defined.has('mcp-group-action'),
      'mcp-group-action is not defined.',
    );
  } finally {
    if (typeof cleanup === 'function') await cleanup();
  }

  // Deactivating takes the pane out of the stack.
  assert.deepEqual(host.panes, []);
});

// ---------------------------------------------------------------------------
// W2

test("W2 the rows are the selected Project's servers with their status and tool count", async () => {
  const { host, pane } = await paneWith([linear, files]);

  try {
    assert.equal(rowsOf(pane).length, 2);
    // Connected: the tool count, with the status in the row's title.
    const linearRow = normalized(rowNamed(pane, 'Linear').textContent);
    assert.match(linearRow, /3 tools/);
    assert.equal(rowButton(pane, 'Linear').title, 'Linear — Connected');
    // Otherwise: the status, and no tool count.
    const filesRow = normalized(rowNamed(pane, 'Files').textContent);
    assert.match(filesRow, /Idle/);
    assert.doesNotMatch(filesRow, /tools/);

    // Another Project selected: its servers, through a watch in its scope.
    const p1 = await watchOf(host, 'p1');
    await host.select({ id: 'p2', name: 'Elsewhere' });
    const p2 = await watchOf(host, 'p2');
    assert.equal(p1.disposed, true, "p1's watch outlived the selection.");
    await emit(p2, [sentry]);

    assert.equal(rowsOf(pane).length, 1);
    const sentryRow = normalized(rowNamed(pane, 'Sentry').textContent);
    assert.match(sentryRow, /Disabled/);
    assert.doesNotMatch(sentryRow, /tools/);
    assert.doesNotMatch(normalized(pane.rows.textContent), /Linear|Files/);
  } finally {
    await pane.close();
  }
});

test('W2 every status reads as its label', async () => {
  const labels: readonly [McpServerView['status']['state'], string][] = [
    ['disabled', 'Disabled'],
    ['idle', 'Idle'],
    ['connecting', 'Connecting…'],
    ['connected', 'Connected'],
    ['needs-sign-in', 'Sign in required'],
    ['waiting-for-sandbox', 'Waiting for sandbox'],
    ['error', 'Error'],
  ];
  const servers = labels.map(
    ([state], index): McpServerView => ({
      ...files,
      // Only an http server offers a sign-in.
      ...(state === 'needs-sign-in' ? { transport: notion.transport } : {}),
      id: `s-${state}`,
      name: `Server ${index}`,
      status: state === 'error' ? { state, message: 'exited' } : { state },
    }),
  );
  const { pane } = await paneWith(servers);

  try {
    labels.forEach(([state, label], index) => {
      const name = `Server ${index}`;
      const message = state === 'error' ? ' — exited' : '';
      assert.equal(rowButton(pane, name).title, `${name} — ${label}${message}`);
      const rowElement = rowNamed(pane, name);
      assert.equal(
        rowElement.querySelector('.lucide-log-in') === null,
        true,
        `${name} shows a sign-in icon.`,
      );
      // Every row puts its icon on the header chevron's column and runs to
      // the right edge: no room is kept for its actions, Sign in included.
      const button = rowButton(pane, name);
      const buttonClasses = (button.getAttribute('class') ?? '').split(/\s+/);
      assert.deepEqual(
        missingClasses(
          button,
          'pl-1.5 pr-2.5 rounded-[4px] group-has-data-[sidebar=menu-action]/menu-item:pr-2.5',
        ),
        [],
        `${name} is not aligned.`,
      );
      assert.equal(
        buttonClasses.includes('pl-3'),
        false,
        `${name} keeps its 12 px inset.`,
      );
      assert.equal(
        buttonClasses.some((className) => className.endsWith('pr-22')),
        false,
        `${name} keeps room for a Sign in action.`,
      );
      if (state === 'needs-sign-in') {
        // The status text itself is the action: a "Sign in" text button.
        const signIn = buttonNamed(rowElement, `Sign in to ${name}`);
        assert.equal(normalized(signIn.textContent), 'Sign in');
        return;
      }
      const row = normalized(rowElement.textContent);
      const shown = state === 'connected' ? '0 tools' : label;
      assert.ok(row.includes(shown), `"${row}" does not read "${shown}".`);
    });
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// W3

test('W3 without a selected Project the pane lists nothing, cannot add and watches nothing', async () => {
  const host = createHost();
  const pane = await openPane(host);

  try {
    await settle(10);
    assert.equal(normalized(pane.rows.textContent), '');
    assert.equal(rowsOf(pane).length, 0);
    assert.equal(
      isDisabled(buttonNamed(pane.header, 'Add MCP server')),
      true,
      'Add MCP server is enabled without a Project.',
    );
    assert.equal(host.watches.length, 0);
  } finally {
    await pane.close();
  }
});

test("W3 until the Project's watch answers the pane is loading, not empty", async () => {
  const host = createHost({ project: { id: 'p1', name: 'Doric' } });
  const pane = await openPane(host);
  const busy = () => pane.rows.querySelector('[aria-busy="true"]') !== null;

  try {
    const p1 = await watchOf(host, 'p1');
    assert.equal(busy(), true, 'The pane does not say it is loading.');

    // Loading is not empty: no notice while the placeholders show.
    assert.doesNotMatch(normalized(pane.rows.textContent), /No MCP servers/);

    // Answered empty, the pane says so: no rows and no placeholders.
    await emit(p1, []);
    assert.equal(busy(), false);
    assert.equal(
      pane.rows.querySelector('[aria-busy]'),
      null,
      'The answered pane still carries aria-busy.',
    );
    assert.equal(rowsOf(pane).length, 0);
    assert.equal(normalized(pane.rows.textContent), 'No MCP servers');

    // Another Project's servers are unknown again until its watch answers.
    await host.select({ id: 'p2', name: 'Elsewhere' });
    const p2 = await watchOf(host, 'p2');
    assert.equal(busy(), true);
    await emit(p2, [sentry]);
    assert.equal(busy(), false);
    assert.equal(rowsOf(pane).length, 1);
  } finally {
    await pane.close();
  }
});

// Sidebar alignment, rows (spec: docs/designs/sidebar-alignment.md §9.5,
// pane rows). happy-dom computes no layout, so the look is
// observable only as the classes that draw it.

/** The `span` of the row's menu button that reads `text`. */
const statusOf = (pane: OpenPane, name: string, text: string): Element => {
  const status = [...rowButton(pane, name).querySelectorAll('span')].find(
    (span) => normalized(span.textContent) === text,
  );
  assert.ok(status !== undefined, `The ${name} row does not read "${text}".`);
  return status as unknown as Element;
};

test("every row's Remove is laid over its right edge on hover or focus, and its status fades out", async () => {
  const { pane } = await paneWith([linear, files, notion]);

  try {
    for (const name of ['Linear', 'Files', 'Notion']) {
      const remove = buttonNamed(rowNamed(pane, name), `Remove ${name}`);
      assert.deepEqual(
        missingClasses(remove, `right-1 ${ON_HOVER}`),
        [],
        `Remove ${name} is not the hover reveal.`,
      );
      assert.equal(remove.style.top, '0.25rem');
      assert.equal(remove.classList.contains('md:opacity-0'), false);
      assert.deepEqual(
        missingClasses(
          remove,
          `${ACTION_STATES} focus-visible:ring-2 ring-sidebar-ring`,
        ),
        [],
        `Remove ${name} lacks the paper hover square or the action outline.`,
      );
      assert.equal(
        remove.classList.contains('hover:bg-sidebar-accent'),
        false,
        `Remove ${name} keeps the accent hover.`,
      );
    }
    for (const [name, text] of [
      ['Linear', '3 tools'],
      ['Files', 'Idle'],
    ] as const) {
      assert.deepEqual(
        missingClasses(
          statusOf(pane, name, text),
          'group-hover/menu-item:opacity-0 group-has-[:focus-visible]/menu-item:opacity-0',
        ),
        [],
        `The ${name} status does not fade out.`,
      );
    }
  } finally {
    await pane.close();
  }
});

test('Sign in reads as a link that stays shown and steps left of Remove on hover', async () => {
  const { pane } = await paneWith([notion]);

  try {
    const signIn = buttonNamed(rowNamed(pane, 'Notion'), 'Sign in to Notion');
    assert.equal(normalized(signIn.textContent), 'Sign in');
    assert.notEqual(
      signIn.querySelector('svg.lucide-external-link'),
      null,
      'Sign in has no opens-elsewhere glyph.',
    );
    assert.equal(signIn.title, 'Sign in (opens in your browser)');
    assert.deepEqual(
      missingClasses(
        signIn,
        'underline decoration-sidebar-foreground/40 underline-offset-2 right-1.5 group-hover/menu-item:right-7 group-has-[:focus-visible]/menu-item:right-7',
      ),
      [],
    );
    assert.equal(signIn.classList.contains('opacity-0'), false);
    assert.equal(signIn.classList.contains('pointer-events-none'), false);
    assert.deepEqual(
      missingClasses(
        signIn,
        `${ACTION_OUTLINE} outline-hidden focus-visible:ring-2 ring-sidebar-ring`,
      ),
      [],
      'Sign in lacks the action outline.',
    );
  } finally {
    await pane.close();
  }
});

// Phase 5 (docs/designs/sidebar-alignment.md §11.6, D24; T-5.10, T-5.14): a
// server row's item takes the unselected fill and the outline keyed on its menu
// button; the button draws no fill or ring; reveals follow keyboard focus only.
const tokensOf = (element: Element): string[] =>
  (element.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);

test('T-5.10: each server row has the unselected fill and the menu-button ring; its button draws no fill', async () => {
  const { pane } = await paneWith([linear, files, notion]);

  try {
    for (const name of ['Linear', 'Files', 'Notion']) {
      const row = rowNamed(pane, name);
      assert.deepEqual(
        missingClasses(
          row,
          'rounded-[4px] hover:bg-[var(--paper-ghost-hover)] active:bg-[var(--paper-ghost-pressed)] has-[[data-slot=sidebar-menu-button]:focus-visible]:outline-2 has-[[data-slot=sidebar-menu-button]:focus-visible]:-outline-offset-2 has-[[data-slot=sidebar-menu-button]:focus-visible]:outline-[var(--sidebar-ring)]',
        ),
        [],
        `The ${name} row lacks its states.`,
      );
      assert.equal(row.classList.contains('bg-sidebar-accent'), false);
      const button = rowButton(pane, name);
      assert.deepEqual(
        missingClasses(
          button,
          'bg-transparent hover:bg-transparent active:bg-transparent data-active:bg-transparent focus-visible:ring-0',
        ),
        [],
        `The ${name} button draws a fill or ring.`,
      );
      assert.deepEqual(
        tokensOf(button).filter((token) =>
          [
            'hover:bg-sidebar-accent',
            'active:bg-sidebar-accent',
            'data-active:bg-sidebar-accent',
            'focus-visible:ring-2',
            'hover:text-sidebar-foreground',
            'group-hover/menu-item:bg-sidebar-accent',
            'group-focus-within/menu-item:bg-sidebar-accent',
          ].includes(token),
        ),
        [],
        `The ${name} button keeps a fill or ring of its own.`,
      );
    }
    const signIn = buttonNamed(rowNamed(pane, 'Notion'), 'Sign in to Notion');
    assert.ok(
      signIn.classList.contains('focus-visible:ring-2'),
      'Sign in lost its ring.',
    );
    assert.deepEqual(
      tokensOf(signIn).filter((token) => /^bg-/u.test(token)),
      [],
      'Sign in draws a fill.',
    );
  } finally {
    await pane.close();
  }
});

test('T-5.14: no server row reveals on focus-within', async () => {
  const { pane } = await paneWith([linear, files, notion]);

  try {
    for (const name of ['Linear', 'Files', 'Notion']) {
      const row = rowNamed(pane, name);
      assert.deepEqual(
        [row, ...row.querySelectorAll('*')].flatMap((node) =>
          tokensOf(node).filter((token) =>
            token.startsWith('group-focus-within/menu-item:'),
          ),
        ),
        [],
        `The ${name} row reveals on focus-within.`,
      );
    }
  } finally {
    await pane.close();
  }
});

test('a watch that failed with no servers shows its alert, not the empty notice', async () => {
  const host = createHost({ project: { id: 'p1', name: 'Doric' } });
  const pane = await openPane(host);

  try {
    const p1 = await watchOf(host, 'p1');
    const observer = p1.listener as {
      readonly end?: (error?: ContractError) => void;
    };
    await act(() =>
      observer.end?.(new ContractError('internal', 'The host broke.')),
    );
    await settle();

    const alert = pane.rows.querySelector('[role="alert"]');
    assert.ok(alert !== null, 'The failed watch shows no alert.');
    assert.match(normalized(alert.textContent), /Unable to load MCP servers/);
    assert.equal(rowsOf(pane).length, 0);
    assert.doesNotMatch(normalized(pane.rows.textContent), /No MCP servers/);
  } finally {
    await pane.close();
  }
});

test("the loading placeholders sit on the rows' icon column", async () => {
  const host = createHost({ project: { id: 'p1', name: 'Doric' } });
  const pane = await openPane(host);

  try {
    await watchOf(host, 'p1');
    const skeletons = [
      ...pane.rows.querySelectorAll('[data-slot="sidebar-menu-skeleton"]'),
    ] as unknown as HTMLElement[];
    assert.ok(skeletons.length > 0, 'The loading pane shows no placeholders.');
    for (const skeleton of skeletons) {
      assert.deepEqual(missingClasses(skeleton, 'pl-1.5'), []);
      assert.equal(skeleton.classList.contains('pl-3'), false);
      assert.equal(skeleton.classList.contains('pr-8'), false);
    }
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// W4

test('W4 adding an http server with a credential header creates it in the Project', async () => {
  const { host, pane } = await paneWith([]);

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');

    await type(controlLabelled(dialog, 'Name'), 'Linear');
    await pickTransport(dialog, 'HTTP');
    // Each half of the Transport segmented control carries an icon.
    for (const transport of ['HTTP', 'stdio']) {
      const toggle = buttonNamed(groupNamed(dialog, 'Transport'), transport);
      assert.equal(
        toggle.querySelector('svg') !== null,
        true,
        `The ${transport} toggle has no icon.`,
      );
    }
    await type(controlLabelled(dialog, 'URL'), 'https://mcp.linear.app/mcp');
    // The headers are a table; with none yet it says so.
    assert.deepEqual(columnsOf(groupNamed(dialog, 'Headers')), [
      'Key',
      'Value',
      'Remove',
    ]);
    assert.equal(tableBodyOf(groupNamed(dialog, 'Headers')), 'No headers');
    await click(buttonNamed(dialog, 'Add header'));
    const headers = groupNamed(dialog, 'Headers');
    await type(controlLabelled(headers, 'Key'), 'Authorization');
    await pickMenuItem(
      controlLabelled(headers, 'Choose a credential'),
      'Linear token',
    );
    // The credential is shown by name, in place of the plain value.
    assert.equal(
      credentialShown(groupNamed(dialog, 'Headers')),
      'Linear token',
    );
    assert.equal(
      controlsLabelled(groupNamed(dialog, 'Headers'), 'Value').length,
      0,
      'A header with a credential still offers a plain value.',
    );
    await setChecked(controlLabelled(dialog, 'Enabled'), true);
    // Enabled is a switch in the footer, beside Cancel and Save.
    assert.equal(
      inFooter(controlLabelled(dialog, 'Enabled')),
      true,
      'Enabled is not in the dialog footer.',
    );
    assert.equal(footerSwitchState(dialog), 'true');
    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'create').length > 0,
      'Save never called create.',
    );

    assert.deepEqual(callsOf(host, 'create'), [
      {
        method: 'create',
        scope: { projectId: 'p1' },
        input: {
          name: 'Linear',
          enabled: true,
          transport: {
            kind: 'http',
            url: 'https://mcp.linear.app/mcp',
            headers: [{ name: 'Authorization', credentialId: 'c1' }],
          },
        } satisfies McpServerInput,
      },
    ]);
  } finally {
    await pane.close();
  }
});

test('W4 adding a stdio server sends its command, arguments, directory and environment', async () => {
  const { host, pane } = await paneWith([]);

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');

    await type(controlLabelled(dialog, 'Name'), 'Files');
    await pickTransport(dialog, 'stdio');
    // One command line holds the command and its arguments.
    await type(controlLabelled(dialog, 'Command'), 'npx -y @mcp/files');
    assert.equal(
      controlsLabelled(dialog, 'Arguments').length,
      0,
      'The dialog still has an Arguments control.',
    );
    // The working directory sits under Advanced, closed at first.
    await click(buttonNamed(dialog, 'Advanced'));
    await type(controlLabelled(dialog, 'Working directory'), '/workspace');
    await click(buttonNamed(dialog, 'Add variable'));
    const environment = groupNamed(dialog, 'Environment');
    assert.deepEqual(columnsOf(environment), ['Key', 'Value', 'Remove']);
    await type(controlLabelled(environment, 'Key'), 'LOG_LEVEL');
    await type(controlLabelled(environment, 'Value'), 'debug');
    await setChecked(controlLabelled(dialog, 'Enabled'), true);
    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'create').length > 0,
      'Save never called create.',
    );

    assert.deepEqual(callsOf(host, 'create'), [
      {
        method: 'create',
        scope: { projectId: 'p1' },
        input: {
          name: 'Files',
          enabled: true,
          transport: {
            kind: 'stdio',
            command: 'npx',
            args: ['-y', '@mcp/files'],
            cwd: '/workspace',
            env: [{ name: 'LOG_LEVEL', value: 'debug' }],
          },
        } satisfies McpServerInput,
      },
    ]);
  } finally {
    await pane.close();
  }
});

test('W4 a quoted command line splits into the command and its arguments', async () => {
  const { host, pane } = await paneWith([]);

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');

    await type(controlLabelled(dialog, 'Name'), 'Node');
    await pickTransport(dialog, 'stdio');
    await type(
      controlLabelled(dialog, 'Command'),
      String.raw`node "My Server/index.js" --label 'a b' it\'s`,
    );
    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'create').length > 0,
      'Save never called create.',
    );

    assert.deepEqual(
      callsOf(host, 'create').map(({ input }) => {
        const { transport } = input as McpServerInput;
        return transport.kind === 'stdio'
          ? { command: transport.command, args: transport.args }
          : { kind: transport.kind };
      }),
      [
        {
          command: 'node',
          args: ['My Server/index.js', '--label', 'a b', "it's"],
        },
      ],
    );
  } finally {
    await pane.close();
  }
});

test('W4 a command line with an open quote is refused at Save', async () => {
  const { host, pane } = await paneWith([]);

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');

    await type(controlLabelled(dialog, 'Name'), 'Files');
    await pickTransport(dialog, 'stdio');
    await type(controlLabelled(dialog, 'Command'), 'npx "@mcp/files');
    await click(buttonNamed(dialog, 'Save'));
    await settle(10);

    assert.equal(callsOf(host, 'create').length, 0, 'Save created the server.');
    assert.equal(
      controlLabelled(dialog, 'Command').getAttribute('aria-invalid'),
      'true',
    );
    assert.ok(
      normalized(dialog.textContent).includes(commandQuoteMessage),
      'The dialog does not say to close the open quote.',
    );
  } finally {
    await pane.close();
  }
});

test('W4 the fields carry example placeholders', async () => {
  const { pane } = await paneWith([]);

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');
    await pickTransport(dialog, 'HTTP');

    const shown: Record<string, string | null> = {
      name: placeholderOf(dialog, 'Name'),
      url: placeholderOf(dialog, 'URL'),
    };
    await click(buttonNamed(dialog, 'Add header'));
    shown.headerKey = placeholderOf(groupNamed(dialog, 'Headers'), 'Key');
    shown.headerValue = placeholderOf(groupNamed(dialog, 'Headers'), 'Value');
    await pickTransport(dialog, 'stdio');
    shown.command = placeholderOf(dialog, 'Command');
    await click(buttonNamed(dialog, 'Advanced'));
    shown.cwd = placeholderOf(dialog, 'Working directory');
    await click(buttonNamed(dialog, 'Add variable'));
    shown.variableKey = placeholderOf(groupNamed(dialog, 'Environment'), 'Key');

    assert.deepEqual(shown, {
      name: 'GitHub',
      url: 'https://example.com/mcp',
      headerKey: 'Authorization',
      headerValue: 'Plain value',
      command: 'npx -y @modelcontextprotocol/server-everything',
      cwd: "The sandbox's default",
      variableKey: 'LOG_LEVEL',
    });
  } finally {
    await pane.close();
  }
});

test('W4 every Advanced field of an http server says what it does, and what is typed reaches create', async () => {
  const { host, pane } = await paneWith([]);

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');
    await type(controlLabelled(dialog, 'Name'), 'Figma');
    await pickTransport(dialog, 'HTTP');
    await type(controlLabelled(dialog, 'URL'), 'https://mcp.figma.com/mcp');
    await click(buttonNamed(dialog, 'Advanced'));
    const advanced = [
      'OAuth client name',
      'OAuth scopes',
      'MCP client name',
      'MCP client version',
    ];

    assert.deepEqual(
      advanced.filter((label) => descriptionOf(dialog, label) === ''),
      [],
      'These Advanced fields have no description.',
    );
    assert.deepEqual(
      advanced.map((label) => placeholderOf(dialog, label)),
      ['Doric', 'read write', 'doric', '1.0.0'],
    );

    await type(controlLabelled(dialog, 'OAuth client name'), 'Claude Code');
    await type(
      controlLabelled(dialog, 'OAuth scopes'),
      'files:read files:write',
    );
    await type(controlLabelled(dialog, 'MCP client name'), 'claude-code');
    await type(controlLabelled(dialog, 'MCP client version'), '2.1.0');
    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'create').length > 0,
      'Save never called create.',
    );

    assert.deepEqual(callsOf(host, 'create')[0]?.input, {
      name: 'Figma',
      enabled: true,
      transport: {
        kind: 'http',
        url: 'https://mcp.figma.com/mcp',
        headers: [],
        clientName: 'Claude Code',
        scopes: ['files:read', 'files:write'],
        clientInfo: { name: 'claude-code', version: '2.1.0' },
      },
    } satisfies McpServerInput);
  } finally {
    await pane.close();
  }
});

test('W4 every Advanced field of a stdio server says what it does', async () => {
  const { pane } = await paneWith([]);

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');
    await pickTransport(dialog, 'stdio');
    await click(buttonNamed(dialog, 'Advanced'));

    assert.deepEqual(
      ['Working directory', 'MCP client name', 'MCP client version'].filter(
        (label) => descriptionOf(dialog, label) === '',
      ),
      [],
      'These Advanced fields have no description.',
    );
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// W5

test('W5 editing a server starts from its view and updates it by id', async () => {
  const { host, pane } = await paneWith([linear, files]);

  try {
    // The row itself opens the editor; there is no Edit button.
    assert.ok(
      findButton(rowNamed(pane, 'Linear'), 'Edit Linear') === undefined,
      'The Linear row still has an Edit button.',
    );
    await click(rowButton(pane, 'Linear'));
    const dialog = await dialogNamed('Edit MCP server');

    // The dialog's width is important, so a later sheet re-emitting the
    // dialog's default max width cannot narrow it.
    const content = dialog.closest('[data-slot="dialog-content"]');
    assert.deepEqual(
      [content !== null, hasClass(content, 'sm:max-w-3xl!')],
      [true, true],
      'The dialog content is not sm:max-w-3xl!.',
    );

    // The editor has no tabs: its fields and the server's tools and skills
    // are one form, Tools then Skills right after the Headers.
    assert.equal(dialog.querySelectorAll('[role="tab"]').length, 0);
    assert.deepEqual(
      [
        precedes(groupNamed(dialog, 'Headers'), groupNamed(dialog, 'Tools')),
        precedes(groupNamed(dialog, 'Tools'), groupNamed(dialog, 'Skills')),
      ],
      [true, true],
    );
    assert.equal(fieldValue(controlLabelled(dialog, 'Name')), 'Linear');
    assert.equal(
      fieldValue(controlLabelled(dialog, 'URL')),
      'https://mcp.linear.app/mcp',
    );
    // The header's credential is shown by name, with no plain value beside it.
    await waitFor(
      () => credentialShown(groupNamed(dialog, 'Headers')) === 'Linear token',
      'The header never showed its credential, "Linear token".',
    );
    assert.equal(
      controlsLabelled(groupNamed(dialog, 'Headers'), 'Value').length,
      0,
      'A header with a credential still offers a plain value.',
    );
    await type(controlLabelled(dialog, 'URL'), 'https://mcp.linear.app/v2/mcp');
    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'update').length > 0,
      'Save never called update.',
    );

    assert.deepEqual(callsOf(host, 'update'), [
      {
        method: 'update',
        scope: { projectId: 'p1' },
        input: {
          id: 's1',
          name: 'Linear',
          enabled: true,
          transport: {
            kind: 'http',
            url: 'https://mcp.linear.app/v2/mcp',
            headers: [{ name: 'Authorization', credentialId: 'c1' }],
          },
        },
      },
    ]);
    assert.equal(callsOf(host, 'create').length, 0);
  } finally {
    await pane.close();
  }
});

test('W5 editing a stdio server keeps every field it did not change', async () => {
  const { host, pane } = await paneWith([linear, files]);

  try {
    await click(rowButton(pane, 'Files'));
    const dialog = await dialogNamed('Edit MCP server');

    // Tools and Skills follow the Environment, before the Advanced fields.
    assert.deepEqual(
      [
        precedes(
          groupNamed(dialog, 'Environment'),
          groupNamed(dialog, 'Tools'),
        ),
        precedes(groupNamed(dialog, 'Tools'), groupNamed(dialog, 'Skills')),
        precedes(groupNamed(dialog, 'Tools'), buttonNamed(dialog, 'Advanced')),
      ],
      [true, true, true],
    );

    // The command and its arguments read as one command line.
    assert.equal(
      fieldValue(controlLabelled(dialog, 'Command')),
      'npx -y @mcp/files',
    );
    assert.equal(
      controlsLabelled(dialog, 'Arguments').length,
      0,
      'The dialog still has an Arguments control.',
    );
    assert.equal(
      fieldValue(controlLabelled(groupNamed(dialog, 'Environment'), 'Value')),
      'debug',
    );
    await click(buttonNamed(dialog, 'Advanced'));
    assert.equal(
      fieldValue(controlLabelled(dialog, 'Working directory')),
      '/workspace',
    );
    await setChecked(controlLabelled(dialog, 'Enabled'), false);
    // Enabled is a switch in the footer, beside Cancel and Save.
    assert.equal(
      inFooter(controlLabelled(dialog, 'Enabled')),
      true,
      'Enabled is not in the dialog footer.',
    );
    assert.equal(footerSwitchState(dialog), 'false');
    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'update').length > 0,
      'Save never called update.',
    );

    assert.deepEqual(callsOf(host, 'update'), [
      {
        method: 'update',
        scope: { projectId: 'p1' },
        input: {
          id: 's2',
          name: 'Files',
          enabled: false,
          transport: {
            kind: 'stdio',
            command: 'npx',
            args: ['-y', '@mcp/files'],
            cwd: '/workspace',
            env: [{ name: 'LOG_LEVEL', value: 'debug' }],
          },
        },
      },
    ]);
  } finally {
    await pane.close();
  }
});

test('W5 arguments with spaces and quotes read back quoted and save unchanged', async () => {
  const docs: McpServerView = {
    ...files,
    id: 's6',
    name: 'Docs',
    transport: {
      kind: 'stdio',
      command: 'npx',
      args: ['--root', '/my files', "it's"],
      env: [],
    },
  };
  const { host, pane } = await paneWith([docs]);

  try {
    await click(rowButton(pane, 'Docs'));
    const dialog = await dialogNamed('Edit MCP server');

    assert.equal(
      fieldValue(controlLabelled(dialog, 'Command')),
      String.raw`npx --root '/my files' 'it'\''s'`,
    );
    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'update').length > 0,
      'Save never called update.',
    );

    assert.deepEqual(
      callsOf(host, 'update').map(({ input }) => input),
      [
        {
          id: 's6',
          name: 'Docs',
          enabled: true,
          transport: {
            kind: 'stdio',
            command: 'npx',
            args: ['--root', '/my files', "it's"],
            env: [],
          },
        },
      ],
    );
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// W6

test('W6 removing a server asks first and removes it by id once confirmed', async () => {
  const { host, pane } = await paneWith([linear, files]);

  try {
    await click(buttonNamed(rowNamed(pane, 'Linear'), 'Remove Linear'));
    const alert = await dialogNamed('Remove Linear?', 'alertdialog');
    assert.equal(callsOf(host, 'remove').length, 0, 'Removed before asking.');

    await click(buttonNamed(alert, 'Remove'));
    await waitFor(
      () => callsOf(host, 'remove').length > 0,
      'Confirming never called remove.',
    );

    assert.deepEqual(callsOf(host, 'remove'), [
      { method: 'remove', scope: { projectId: 'p1' }, input: { id: 's1' } },
    ]);
  } finally {
    await pane.close();
  }
});

test('W6 cancelling the removal removes nothing', async () => {
  const { host, pane } = await paneWith([linear, files]);

  try {
    await click(buttonNamed(rowNamed(pane, 'Linear'), 'Remove Linear'));
    const alert = await dialogNamed('Remove Linear?', 'alertdialog');
    await click(buttonNamed(alert, 'Cancel'));
    await settle(10);

    assert.deepEqual(callsOf(host, 'remove'), []);
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// W7

test('W7 signing in opens the authorization page between signIn and finishSignIn', async () => {
  const errored: McpServerView = {
    ...files,
    id: 's5',
    name: 'Shell',
    status: { state: 'error', message: 'exited' },
  };
  const { host, pane } = await paneWith([notion, linear, errored]);

  try {
    // Only an http server that needs a sign-in offers one.
    assert.equal(findButton(pane.rows, 'Sign in to Linear'), undefined);
    assert.equal(findButton(pane.rows, 'Sign in to Shell'), undefined);

    const notionRow = rowNamed(pane, 'Notion');
    assert.equal(
      notionRow.querySelector('.lucide-log-in') === null,
      true,
      'The Notion row shows a sign-in icon.',
    );
    const signIn = buttonNamed(notionRow, 'Sign in to Notion');
    assert.equal(normalized(signIn.textContent), 'Sign in');

    await click(signIn);
    await waitFor(
      () => host.steps.length >= 3,
      `The sign-in stopped after: ${host.steps.join(', ')}.`,
    );

    assert.deepEqual(host.steps, [
      'signIn s4',
      `open ${authorizeUrl}`,
      'finishSignIn s4',
    ]);
    assert.deepEqual(
      [...callsOf(host, 'signIn'), ...callsOf(host, 'finishSignIn')].map(
        ({ scope, input }) => ({ scope, input }),
      ),
      [
        { scope: { projectId: 'p1' }, input: { id: 's4' } },
        { scope: { projectId: 'p1' }, input: { id: 's4' } },
      ],
    );
    await settle(10);
    assert.deepEqual(toastsOf(), []);
  } finally {
    await pane.close();
  }
});

test('W7 a sign-in that fails to finish says so in a toast', async () => {
  const { host, pane } = await paneWith([notion], {
    mcp: {
      finishSignIn: async () => {
        throw new ContractError('internal', 'The authorization was refused.');
      },
    },
  });

  try {
    await click(buttonNamed(rowNamed(pane, 'Notion'), 'Sign in to Notion'));
    await waitFor(
      () => toastsOf().length > 0,
      `No toast after: ${host.steps.join(', ')}.`,
    );

    assert.deepEqual(host.steps, [
      'signIn s4',
      `open ${authorizeUrl}`,
      'finishSignIn s4',
    ]);
    assert.equal(toastsOf().length, 1);
  } finally {
    await pane.close();
  }
});

test('W7 once the browser opened, signing in again restarts the sign-in', async () => {
  const finish = finishes();
  const { host, pane } = await paneWith([notion], {
    mcp: { finishSignIn: finish.answer },
  });
  const signInButton = () =>
    buttonNamed(rowNamed(pane, 'Notion'), 'Sign in to Notion');

  try {
    await click(signInButton());
    await waitFor(
      () => finish.answers.length === 1,
      `The sign-in stopped after: ${host.steps.join(', ')}.`,
    );
    // The host waits for the browser for minutes; the reader may retry.
    assert.equal(isDisabled(signInButton()), false);

    await click(signInButton());
    await waitFor(
      () => finish.answers.length === 2,
      `The retry stopped after: ${host.steps.join(', ')}.`,
    );
    assert.deepEqual(host.steps, [
      'signIn s4',
      `open ${authorizeUrl}`,
      'finishSignIn s4',
      'signIn s4',
      `open ${authorizeUrl}`,
      'finishSignIn s4',
    ]);

    // The host cancels the first when the second starts; that is no failure.
    finish.answers[0]?.reject(replaced());
    finish.answers[1]?.resolve(signedIn);
    await settle(10);
    assert.deepEqual(toastsOf(), []);
  } finally {
    await pane.close();
  }
});

test('W7 a browser that did not open leaves the link on screen, with a copy action', async () => {
  const finish = finishes();
  const { host, pane } = await paneWith([notion], {
    browserOpens: false,
    mcp: { finishSignIn: finish.answer },
  });

  try {
    await click(buttonNamed(rowNamed(pane, 'Notion'), 'Sign in to Notion'));
    await waitFor(
      () => toastsOf().some((text) => text.includes(authorizeUrl)),
      `No toast with the link after: ${host.steps.join(', ')}.`,
    );
    assert.deepEqual(host.steps, [
      'signIn s4',
      `open ${authorizeUrl}`,
      'finishSignIn s4',
    ]);

    // Longer than a toast lasts by default: the sign-in still waits.
    await act(() => new Promise<void>((done) => setTimeout(done, 4600)));
    await settle();
    const [link] = [
      ...window.document.querySelectorAll('[data-sonner-toast]'),
    ] as unknown as HTMLElement[];
    assert.ok(link !== undefined, 'The link vanished while the sign-in waits.');
    assert.match(normalized(link.textContent), /Notion/);

    await click(buttonNamed(link, 'Copy link'));
    assert.equal(await window.navigator.clipboard.readText(), authorizeUrl);
    assert.equal(toastsOf().length, 1, 'Copying the link closed it.');

    // Signed in, the link is spent.
    finish.answers[0]?.resolve(signedIn);
    await waitFor(
      () => toastsOf().length === 0,
      'The link outlived the sign-in.',
    );
  } finally {
    await pane.close();
  }
});

test("W7 a replaced sign-in neither says it was cancelled nor takes the newer one's toast", async () => {
  const finish = finishes();
  const { host, pane } = await paneWith([notion], {
    browserOpens: false,
    mcp: { finishSignIn: finish.answer },
  });
  const signInButton = () =>
    buttonNamed(rowNamed(pane, 'Notion'), 'Sign in to Notion');

  try {
    await click(signInButton());
    await waitFor(
      () => finish.answers.length === 1,
      `The sign-in stopped after: ${host.steps.join(', ')}.`,
    );
    await click(signInButton());
    await waitFor(
      () => finish.answers.length === 2,
      `The retry stopped after: ${host.steps.join(', ')}.`,
    );

    finish.answers[0]?.reject(replaced());
    await settle(10);
    const toasts = toastsOf();
    assert.equal(toasts.length, 1, `Toasts: ${toasts.join(' | ')}.`);
    assert.ok(toasts[0]?.includes(authorizeUrl), `Toast: ${toasts[0]}.`);
    assert.doesNotMatch(toasts[0] ?? '', /cancelled/);
  } finally {
    await pane.close();
  }
});

test('W7 a sign-in under way outlives the pane collapsing', async () => {
  const finish = finishes();
  const { host, pane } = await paneWith([notion], {
    mcp: { finishSignIn: finish.answer },
  });

  try {
    await click(buttonNamed(rowNamed(pane, 'Notion'), 'Sign in to Notion'));
    await waitFor(
      () => finish.answers.length === 1,
      `The sign-in stopped after: ${host.steps.join(', ')}.`,
    );

    await pane.reopen();
    await emit(await watchOf(host, 'p1'), [notion]);
    await click(buttonNamed(rowNamed(pane, 'Notion'), 'Sign in to Notion'));
    await waitFor(
      () => finish.answers.length === 2,
      `The retry stopped after: ${host.steps.join(', ')}.`,
    );

    // The first sign-in is the replaced one, whichever element started it.
    finish.answers[0]?.reject(replaced());
    await settle(10);
    assert.deepEqual(toastsOf(), []);

    // The one that counts still reports its failure.
    finish.answers[1]?.reject(
      new ContractError('mcp_signin_failed', 'The authorization was refused.'),
    );
    await waitFor(() => toastsOf().length === 1, 'The failure went unsaid.');
    assert.match(toastsOf()[0] ?? '', /refused/);
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// W8

test('W8 the credential picker lists the stored credentials and creates a new token', async () => {
  const { host, pane } = await paneWith([]);

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');
    await type(controlLabelled(dialog, 'Name'), 'Linear');
    await pickTransport(dialog, 'HTTP');
    await type(controlLabelled(dialog, 'URL'), 'https://mcp.linear.app/mcp');
    await click(buttonNamed(dialog, 'Add header'));
    await type(
      controlLabelled(groupNamed(dialog, 'Headers'), 'Key'),
      'X-Api-Key',
    );

    const offered = await pickMenuItem(
      controlLabelled(groupNamed(dialog, 'Headers'), 'Choose a credential'),
      'New credential…',
    );
    assert.deepEqual(offered, [
      'Plain value',
      'Linear token',
      'GitHub token',
      'New credential…',
    ]);

    const create = await dialogNamed('New credential');
    assert.deepEqual(
      [placeholderOf(create, 'Name'), placeholderOf(create, 'Secret')],
      ['GitHub token', 'Paste the token'],
    );
    await type(controlLabelled(create, 'Name'), 'Linear key');
    await type(controlLabelled(create, 'Secret'), 'lin_api_123');
    await click(buttonNamed(create, 'Create'));
    await waitFor(
      () => host.secretsCreated.length > 0,
      'Create never called secrets/v1.create.',
    );
    assert.deepEqual(host.secretsCreated, [
      { kind: 'API_TOKEN', name: 'Linear key', secret: 'lin_api_123' },
    ]);
    // The header now holds the new credential, shown by its name.
    await waitFor(
      () => credentialShown(groupNamed(dialog, 'Headers')) === 'Linear key',
      'The header never showed the new credential, "Linear key".',
    );

    await setChecked(controlLabelled(dialog, 'Enabled'), true);
    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'create').length > 0,
      'Save never called create.',
    );

    assert.deepEqual(
      callsOf(host, 'create').map(({ input }) => input),
      [
        {
          name: 'Linear',
          enabled: true,
          transport: {
            kind: 'http',
            url: 'https://mcp.linear.app/mcp',
            headers: [{ name: 'X-Api-Key', credentialId: 'c-new' }],
          },
        },
      ],
    );
  } finally {
    await pane.close();
  }
});

test('W8 choosing Plain value again brings back the value typed before', async () => {
  const { host, pane } = await paneWith([]);

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');
    await type(controlLabelled(dialog, 'Name'), 'Linear');
    await pickTransport(dialog, 'HTTP');
    await type(controlLabelled(dialog, 'URL'), 'https://mcp.linear.app/mcp');
    await click(buttonNamed(dialog, 'Add header'));
    await type(
      controlLabelled(groupNamed(dialog, 'Headers'), 'Key'),
      'X-Api-Key',
    );
    await type(controlLabelled(groupNamed(dialog, 'Headers'), 'Value'), 'ab');

    await pickMenuItem(
      controlLabelled(groupNamed(dialog, 'Headers'), 'Choose a credential'),
      'Linear token',
    );
    assert.equal(
      credentialShown(groupNamed(dialog, 'Headers')),
      'Linear token',
    );
    assert.equal(
      controlsLabelled(groupNamed(dialog, 'Headers'), 'Value').length,
      0,
      'A header with a credential still offers a plain value.',
    );

    await pickMenuItem(
      controlLabelled(groupNamed(dialog, 'Headers'), 'Choose a credential'),
      'Plain value',
    );
    assert.equal(
      controlsLabelled(groupNamed(dialog, 'Headers'), 'Credential').length,
      0,
      'A plain header still shows a credential.',
    );
    // The value typed before the credential was chosen is still there.
    assert.equal(
      fieldValue(controlLabelled(groupNamed(dialog, 'Headers'), 'Value')),
      'ab',
    );
    await type(controlLabelled(groupNamed(dialog, 'Headers'), 'Value'), 'abc');
    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'create').length > 0,
      'Save never called create.',
    );

    assert.deepEqual(
      callsOf(host, 'create').map(({ input }) => {
        const { transport } = input as McpServerInput;
        return transport.kind === 'http' ? transport.headers : [];
      }),
      [[{ name: 'X-Api-Key', value: 'abc' }]],
    );
  } finally {
    await pane.close();
  }
});

test('W8 a credential the reader cancelled before it was stored is not attached', async () => {
  const stored = deferred<unknown>();
  const { host, pane } = await paneWith([], {
    createSecret: () => stored.promise,
  });

  try {
    await click(buttonNamed(pane.header, 'Add MCP server'));
    const dialog = await dialogNamed('Add MCP server');
    await type(controlLabelled(dialog, 'Name'), 'Linear');
    await pickTransport(dialog, 'HTTP');
    await type(controlLabelled(dialog, 'URL'), 'https://mcp.linear.app/mcp');
    await click(buttonNamed(dialog, 'Add header'));
    await type(
      controlLabelled(groupNamed(dialog, 'Headers'), 'Key'),
      'X-Api-Key',
    );
    await pickMenuItem(
      controlLabelled(groupNamed(dialog, 'Headers'), 'Choose a credential'),
      'New credential…',
    );

    const create = await dialogNamed('New credential');
    await type(controlLabelled(create, 'Name'), 'Linear key');
    await type(controlLabelled(create, 'Secret'), 'lin_api_123');
    await click(buttonNamed(create, 'Create'));
    await waitFor(
      () => host.secretsCreated.length > 0,
      'Create never called secrets/v1.create.',
    );
    await click(buttonNamed(create, 'Cancel'));
    stored.resolve({
      id: 'c-new',
      kind: 'API_TOKEN',
      name: 'Linear key',
      hasSecret: true,
    });
    await settle(10);

    await click(buttonNamed(dialog, 'Save'));
    await waitFor(
      () => callsOf(host, 'create').length > 0,
      'Save never called create.',
    );
    assert.deepEqual(
      callsOf(host, 'create').map(({ input }) => {
        const { transport } = input as McpServerInput;
        return transport.kind === 'http' ? transport.headers : [];
      }),
      [[{ name: 'X-Api-Key', value: '' }]],
    );
  } finally {
    await pane.close();
  }
});

test('W8 the key icon is tinted while the entry holds a credential', async () => {
  const { pane } = await paneWith([linear, files]);

  try {
    await click(rowButton(pane, 'Linear'));
    const dialog = await dialogNamed('Edit MCP server');
    await waitFor(
      () => credentialShown(groupNamed(dialog, 'Headers')) === 'Linear token',
      'The header never showed its credential, "Linear token".',
    );
    assert.equal(keyTinted(groupNamed(dialog, 'Headers')), true);

    await pickMenuItem(
      controlLabelled(groupNamed(dialog, 'Headers'), 'Choose a credential'),
      'Plain value',
    );
    assert.equal(keyTinted(groupNamed(dialog, 'Headers')), false);

    await pickMenuItem(
      controlLabelled(groupNamed(dialog, 'Headers'), 'Choose a credential'),
      'GitHub token',
    );
    assert.equal(
      credentialShown(groupNamed(dialog, 'Headers')),
      'GitHub token',
    );
    assert.equal(keyTinted(groupNamed(dialog, 'Headers')), true);
  } finally {
    await pane.close();
  }
});

test('W8 the credential menu is as wide as its items, at least 12rem', async () => {
  const { pane } = await paneWith([linear, files]);

  try {
    await click(rowButton(pane, 'Linear'));
    const dialog = await dialogNamed('Edit MCP server');
    const content = () =>
      window.document.querySelector(
        '[data-slot="dropdown-menu-content"]',
      ) as unknown as Element | null;

    await act(() =>
      press(
        controlLabelled(groupNamed(dialog, 'Headers'), 'Choose a credential'),
      ),
    );
    await waitFor(
      () => content() !== null,
      'The credential menu never opened.',
    );

    assert.deepEqual(
      [hasClass(content(), 'w-auto'), hasClass(content(), 'min-w-48')],
      [true, true],
    );
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// W10

test("W10 the editor's Tools group lists the server's tools and filters them", async () => {
  const { pane } = await paneWith([linear, files]);

  try {
    await click(rowButton(pane, 'Linear'));
    const dialog = await dialogNamed('Edit MCP server');
    const tools = () => groupNamed(dialog, 'Tools');

    assert.deepEqual(columnsOf(tools()), ['Name', 'Description']);
    assert.deepEqual(tableRowsOf(tools()), [
      ['list_issues', 'List the issues of a team.'],
      ['create_issue', 'Create an issue in a team.'],
      ['get_issue', ''],
    ]);

    const filter = controlLabelled(tools(), 'Filter tools');
    assert.equal(filter.getAttribute('placeholder'), 'Filter tools…');
    await type(filter, 'create');
    assert.deepEqual(tableRowsOf(tools()), [
      ['create_issue', 'Create an issue in a team.'],
    ]);
    // The filter ignores case and reads the descriptions too.
    await type(controlLabelled(tools(), 'Filter tools'), 'TEAM');
    assert.deepEqual(
      tableRowsOf(tools()).map(([name]) => name),
      ['list_issues', 'create_issue'],
    );
    await type(controlLabelled(tools(), 'Filter tools'), 'zzz');
    assert.equal(tableBodyOf(tools()), 'No tool matches that filter.');
  } finally {
    await pane.close();
  }
});

test("W10 the editor's Skills group lists the server's skills and filters them", async () => {
  const { pane } = await paneWith([linear, files]);

  try {
    await click(rowButton(pane, 'Linear'));
    const dialog = await dialogNamed('Edit MCP server');
    const skills = () => groupNamed(dialog, 'Skills');

    assert.deepEqual(columnsOf(skills()), ['Name', 'Description']);
    assert.deepEqual(tableRowsOf(skills()), [
      ['triage', 'Sort new issues by team.'],
      ['release-notes', 'Draft release notes from closed issues.'],
    ]);

    const filter = controlLabelled(skills(), 'Filter skills');
    assert.equal(filter.getAttribute('placeholder'), 'Filter skills…');
    // The filter ignores case and reads the descriptions too.
    await type(filter, 'CLOSED');
    assert.deepEqual(
      tableRowsOf(skills()).map(([name]) => name),
      ['release-notes'],
    );
    await type(controlLabelled(skills(), 'Filter skills'), 'zzz');
    assert.equal(tableBodyOf(skills()), 'No skill matches that filter.');
  } finally {
    await pane.close();
  }
});

test('W10 a server without tools or skills says so, and adding a server shows neither', async () => {
  const { pane } = await paneWith([linear, files]);

  try {
    await click(rowButton(pane, 'Files'));
    const edit = await dialogNamed('Edit MCP server');
    assert.deepEqual(
      [
        tableBodyOf(groupNamed(edit, 'Tools')),
        tableBodyOf(groupNamed(edit, 'Skills')),
      ],
      ['No tools', 'No skills'],
    );
    await click(buttonNamed(edit, 'Cancel'));
    await waitFor(
      () => dialogs().length === 0,
      'Cancel never closed the editor.',
    );

    await click(buttonNamed(pane.header, 'Add MCP server'));
    const add = await dialogNamed('Add MCP server');
    assert.deepEqual(
      [
        findGroup(add, 'Tools') === undefined,
        findGroup(add, 'Skills') === undefined,
        add.querySelectorAll('[role="tab"]').length,
      ],
      [true, true, 0],
    );
  } finally {
    await pane.close();
  }
});

test('W10 saving an invalid edit marks the field and updates nothing', async () => {
  const { host, pane } = await paneWith([linear, files]);

  try {
    await click(rowButton(pane, 'Linear'));
    const dialog = await dialogNamed('Edit MCP server');
    await type(controlLabelled(dialog, 'URL'), '');

    await click(buttonNamed(dialog, 'Save'));
    await settle();

    assert.equal(
      controlLabelled(dialog, 'URL').getAttribute('aria-invalid'),
      'true',
    );
    assert.ok(
      normalized(dialog.textContent).includes(
        'Enter an http:// or https:// URL.',
      ),
      'The dialog does not show the URL error.',
    );
    assert.equal(callsOf(host, 'update').length, 0);
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// W11 — the editor's look (ui-redesign §3.1 mcp row, S22, S23; Figma
// `35:4247`, `35:4446`, `35:4810`, `36:6755`)

/** The classes of `element`, split. */
const classesOf = (element: Element): string[] =>
  (element.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);

test('W11 the editor draws its tables without header rule or row dividers, in a box with an edge, over a footer without a top rule', async () => {
  const { pane } = await paneWith([linear, files]);

  try {
    await click(rowButton(pane, 'Linear'));
    const dialog = await dialogNamed('Edit MCP server');
    const tables = [...dialog.querySelectorAll('table')];
    // Headers, Tools and Skills.
    assert.equal(tables.length, 3);

    for (const table of tables) {
      const head = table.querySelector('thead');
      assert.ok(head !== null, 'A table has no header.');
      // The vendored header draws its rule through `[&_tr]:border-b`.
      assert.ok(
        !classesOf(head).includes('[&_tr]:border-b'),
        `A table header draws its rule: "${head.getAttribute('class')}".`,
      );
      for (const row of table.querySelectorAll('tr')) {
        assert.ok(
          !classesOf(row).includes('border-b'),
          `A table row draws a divider: "${row.getAttribute('class')}".`,
        );
      }
      // The box around the table keeps its edge.
      const box = table.closest('.rounded-lg');
      assert.ok(
        box !== null && classesOf(box).includes('border'),
        'A table lost the edge of its box.',
      );
    }

    const footer = dialog.querySelector('[data-slot="dialog-footer"]');
    assert.ok(footer !== null, 'The editor has no footer.');
    assert.ok(
      !classesOf(footer).includes('border-t'),
      'The editor footer draws a top rule.',
    );
    assert.equal(
      dialog.querySelectorAll('[data-slot="separator"]').length,
      0,
      'The editor draws a section rule.',
    );
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// W9

test('W9 a watch lost with the host generation subscribes again', async () => {
  const { host, pane } = await paneWith([linear]);

  try {
    const first = await watchOf(host, 'p1');
    const observer = first.listener as {
      readonly end?: (error?: ContractError) => void;
    };
    assert.equal(
      typeof observer.end,
      'function',
      'The watch takes no observer, so it cannot learn the stream ended.',
    );
    await act(() =>
      observer.end?.(
        new ContractError('generation_lost', 'The host restarted.'),
      ),
    );

    await waitFor(
      () => host.watches.filter((watch) => watch !== first).length > 0,
      'The pane never watched again.',
      3000,
    );
    const second = host.watches.find((watch) => watch !== first);
    assert.deepEqual(second?.scope, { projectId: 'p1' });

    await emit(second as WatchRecord, [linear, files]);
    assert.equal(rowsOf(pane).length, 2);
    assert.match(normalized(rowNamed(pane, 'Files').textContent), /Idle/);
  } finally {
    await pane.close();
  }
});

// ---------------------------------------------------------------------------
// T-3.8 (sidebar alignment §9.4): the pane is registered through
// `layout.stack/v2`, so the manifest requires it and no longer v1. S84: the
// servers are stored through `storage/v2`, so the manifest is 1.4.0.

test('the MCP manifest is 1.4.0 and requires layout.stack/v2@^2.0.0, not v1, and storage/v2@^2.0.0, not storage/v1', () => {
  const manifest = JSON.parse(
    readFileSync('bundles/features/mcp/manifest.json', 'utf8'),
  ) as { version: string; requires: string[] };

  assert.equal(manifest.version, '1.4.0');
  assert.ok(manifest.requires.includes('layout.stack/v2@^2.0.0'));
  assert.ok(manifest.requires.includes('storage/v2@^2.0.0'));
  assert.ok(
    !manifest.requires.some((entry) => entry.startsWith('storage/v1@')),
    'The MCP bundle still requires storage/v1.',
  );
  assert.ok(
    !manifest.requires.some((entry) => entry.startsWith('layout.stack/v1@')),
    'The MCP bundle still requires layout.stack/v1.',
  );
});
