/**
 * Typed access to the browser module-table React.
 *
 * This package ships no `@types/react`, and the DSH client resolves `react`
 * / `react-dom` from the shared module table at runtime, so the small React
 * surface this UI uses is declared here and checked at this one boundary.
 * `require` is the module-table require the loader hands to the factory.
 */

export interface ReactElement {
  readonly type: unknown;
  readonly props: unknown;
  readonly key: string | null;
}

export type ReactNode =
  | ReactElement
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly ReactNode[];

export type SetState<S> = (next: S | ((previous: S) => S)) => void;

export interface RefBox<T> {
  current: T;
}

/** Minimal DOM event shape used by the handlers below. */
export interface DomEvent<T extends EventTarget = HTMLElement> {
  readonly currentTarget: T;
  readonly target: EventTarget | null;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface KeyEvent<T extends EventTarget = HTMLElement> extends DomEvent<T> {
  readonly key: string;
}

export interface ReactLike {
  readonly Fragment: unknown;
  createElement(type: unknown, props?: object | null, ...children: ReactNode[]): ReactElement;
  useState<S>(initial: S | (() => S)): [S, SetState<S>];
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
  useCallback<F extends (...args: never[]) => unknown>(callback: F, deps: readonly unknown[]): F;
  useRef<T>(initial: T): RefBox<T>;
  useSyncExternalStore<Snapshot>(
    subscribe: (onChange: () => void) => () => void,
    getSnapshot: () => Snapshot,
  ): Snapshot;
}

declare const require: (specifier: string) => unknown;

export const React: ReactLike = require('react') as ReactLike;

/** `React.createElement`, the only element factory this client uses. */
export const h = React.createElement;

interface ReactDomLike {
  createPortal(children: ReactNode, container: Element): ReactElement;
}

function loadReactDom(): ReactDomLike | null {
  try {
    const candidate = require('react-dom') as Partial<ReactDomLike> | undefined;
    return typeof candidate?.createPortal === 'function' ? (candidate as ReactDomLike) : null;
  } catch {
    return null;
  }
}

const reactDom = loadReactDom();

/**
 * Portal children into `document.body` when React DOM is available, and
 * render them in place otherwise (an environment without `react-dom` must
 * still show the dialog, not crash).
 */
export function portal(children: ReactNode, container?: Element | null): ReactNode {
  const target = container ?? (typeof document === 'undefined' ? null : document.body);
  if (reactDom === null || target === null) return children;
  return reactDom.createPortal(children, target);
}
