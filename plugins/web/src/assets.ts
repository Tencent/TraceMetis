import { readFile } from 'node:fs/promises';

export interface AppAssets {
  readonly script: string;
  readonly style: string;
  /** The shared worker the service's pages receive their event streams through. */
  readonly streams: string;
}

const faviconSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
  '<defs><linearGradient id="g" x1="5" y1="5" x2="27" y2="27" gradientUnits="userSpaceOnUse">' +
  '<stop offset="0" stop-color="#19705e"/><stop offset=".55" stop-color="#06b6d4"/>' +
  '<stop offset="1" stop-color="#16a34a"/></linearGradient></defs>' +
  '<rect x="6" y="6" width="20" height="20" rx="5" transform="rotate(45 16 16)" fill="url(#g)"/>' +
  '</svg>';

/** Browser tab icon matching the in-app TraceMetis logo; inline so offline pages keep it. */
export const faviconLink = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(faviconSvg)}">`;

let loaded: Promise<AppAssets> | undefined;
let panel: Promise<{ readonly script: string; readonly style: string }> | undefined;

/** The analysis service's control panel and the app's stylesheet it shares, read once per process. */
export function panelAssets(): Promise<{ readonly script: string; readonly style: string }> {
  panel ??= Promise.all([
    readFile(new URL('./browser/panel.js', import.meta.url), 'utf8'),
    readFile(new URL('../assets/app.css', import.meta.url), 'utf8'),
  ]).then(
    ([script, style]) => ({ script, style }),
    (error: unknown) => {
      panel = undefined;
      throw new Error(
        `The control panel bundle is missing; run "npm run build" (${(error as Error).message})`,
      );
    },
  );
  return panel;
}

/** The bundled browser app and its stylesheet, read once per process. */
export function appAssets(): Promise<AppAssets> {
  loaded ??= Promise.all([
    readFile(new URL('./browser/app.js', import.meta.url), 'utf8'),
    readFile(new URL('../assets/app.css', import.meta.url), 'utf8'),
    readFile(new URL('./browser/streams.js', import.meta.url), 'utf8'),
  ]).then(
    ([script, style, streams]) => ({ script, style, streams }),
    (error: unknown) => {
      loaded = undefined;
      throw new Error(
        `The web app bundle is missing; run "npm run build" (${(error as Error).message})`,
      );
    },
  );
  return loaded;
}
