export default function TenantLoading() {
  return (
    <div role="status" aria-label="Carregando" className="mx-auto w-full max-w-5xl">
      <div aria-hidden="true" className="flex flex-col gap-6 motion-safe:animate-pulse">
        <div className="flex flex-col gap-3">
          <div className="h-8 w-1/2 max-w-64 rounded-md bg-muted" />
          <div className="h-4 w-3/4 max-w-96 rounded-md bg-muted" />
        </div>
        <div className="flex min-h-48 flex-col gap-4 rounded-xl border bg-card p-6">
          <div className="h-5 w-1/3 rounded-md bg-muted" />
          <div className="h-4 w-full rounded-md bg-muted" />
          <div className="h-4 w-4/5 rounded-md bg-muted" />
          <div className="h-4 w-3/5 rounded-md bg-muted" />
        </div>
      </div>
    </div>
  );
}
