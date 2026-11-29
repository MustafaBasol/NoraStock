import { Navigate } from 'react-router-dom';
import { useSession } from '../context/SessionContext';
import { homeRoute } from '../navigation/buildNavGroups';
import { canViewInventory } from '../utils/permissions';
import { useAuth } from '../context/AuthContext';

/** `/` -> the stock dashboard (Pro dashboard when entitled, otherwise the stock page). */
export default function Home() {
  const { hasFeature } = useSession();
  const { user } = useAuth();
  return <Navigate to={homeRoute(hasFeature('inventory.pro'), canViewInventory(user))} replace />;
}
