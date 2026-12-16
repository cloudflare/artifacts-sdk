import type { ReactNode } from 'react';
import { Banner, Loader } from '@cloudflare/kumo';

export function QueryGate({
  query,
  children,
}: {
  query: { isLoading: boolean; error: Error | null };
  children: ReactNode;
}) {
  if (query.isLoading) {
    return (
      <div className="flex justify-center py-10" role="status" aria-label="Loading">
        <Loader />
      </div>
    );
  }
  if (query.error) {
    return <Banner variant="error">{query.error.message}</Banner>;
  }
  return children;
}
