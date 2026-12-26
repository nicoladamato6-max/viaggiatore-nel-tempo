// Schermata mostrata se un errore di rendering fa cadere l'app (prima: schermo bianco senza spiegazioni).
export function ErrorFallback() {
  return (
    <div role="alert" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '1rem', height: '100vh', padding: '2rem', textAlign: 'center', background: '#060b14', color: '#c8d8f0', fontFamily: 'monospace' }}>
      <div style={{ color: '#00c8ff', fontSize: '1.1rem', letterSpacing: '0.1em' }}>◌ QUALCOSA È ANDATO STORTO</div>
      <p style={{ maxWidth: '32rem', margin: 0, lineHeight: 1.5, opacity: 0.85 }}>
        Si è verificato un errore imprevisto. L&apos;abbiamo registrato (senza dati personali). Ricarica la pagina per riprendere il viaggio.
        <br />An unexpected error occurred. It has been logged (no personal data). Reload the page to continue.
      </p>
      <button
        onClick={() => window.location.reload()}
        style={{ padding: '0.6rem 1.4rem', background: 'transparent', color: '#00c8ff', border: '1px solid #00c8ff', borderRadius: '4px', cursor: 'pointer', fontFamily: 'inherit', letterSpacing: '0.08em' }}
      >
        ↻ Ricarica / Reload
      </button>
    </div>
  );
}
