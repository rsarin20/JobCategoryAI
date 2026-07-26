import { getServices } from '@/lib/server/services';
import { buildDashboard } from '@/lib/server/dashboard';
import { Dashboard } from '@/components/Dashboard';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const services = getServices();
  const initial = await buildDashboard(services);
  return <Dashboard initial={initial} />;
}
