import { Window } from "happy-dom";
const window = new Window({ url: "http://localhost/" });
for (const k of [
  "window",
  "location",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "MutationObserver",
  "ResizeObserver",
  "Event",
  "ShadowRoot",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "matchMedia",
  "navigator",
  "CSS",
  "HTMLInputElement",
  "IntersectionObserver",
  "HTMLButtonElement",
  "SVGElement",
])
  Object.defineProperty(globalThis, k, { value: window[k], configurable: true, writable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
await import("./render-session.mjs");
