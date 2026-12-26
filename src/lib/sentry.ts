// Inizializzazione di Sentry (A9). SENZA DSN e' un no-op: in locale e nelle build senza il segreto non succede nulla.
// La logica di protezione dei dati sta in ./monitoring.ts (pura e collaudata).
import * as Sentry from '@sentry/react';
import { DENY_URLS, detectEnvironment, isNoise, makeEventLimiter, scrubBreadcrumb, scrubEvent, type AppEnvironment, type LooseBreadcrumb, type LooseEvent } from './monitoring';

const MAX_EVENTS_PER_SESSION = 20;

/** Opzioni di Sentry. Esportata per poterle provare con un trasporto finto (nessun invio) in un browser vero. */
export function buildOptions(dsn: string, environment: AppEnvironment, release?: string): Sentry.BrowserOptions {
  const allow = makeEventLimiter(MAX_EVENTS_PER_SESSION);
  return {
    dsn,
    environment,
    release,
    // SDK v11: i valori predefiniti RACCOLGONO utente, cookie, intestazioni e query degli URL. Qui si spegne tutto: servono solo
    // messaggio, stack, browser e pagina. (Seconda barriera: scrubEvent in ./monitoring.ts. Terza, lato Sentry: "Prevent Storing of IP Addresses".)
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
    },
    tracesSampleRate: 0,            // niente tracing: serve solo il conteggio degli errori
    maxBreadcrumbs: 30,
    denyUrls: DENY_URLS,            // estensioni del browser
    beforeSend(event) {
      if (isNoise(event as unknown as LooseEvent) || !allow()) return null;
      return scrubEvent(event as unknown as LooseEvent) as unknown as typeof event;
    },
    beforeBreadcrumb(breadcrumb) {
      return scrubBreadcrumb(breadcrumb as unknown as LooseBreadcrumb) as unknown as typeof breadcrumb | null;
    },
  };
}

export function initMonitoring(): void {
  const dsn = (import.meta.env.VITE_SENTRY_DSN as string | undefined)?.trim();
  const environment = detectEnvironment(window.location.hostname);
  if (!dsn || environment === 'development') return;
  Sentry.init(buildOptions(dsn, environment, (import.meta.env.VITE_APP_RELEASE as string | undefined) || undefined));
}

export { Sentry };
