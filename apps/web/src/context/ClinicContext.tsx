/**
 * ClinicContext — compatibility facade: the "clinic" of the ported inventory UI
 * is the selected SITE (Şube/Lokasyon) of the session. There is no aggregate
 * "all sites" view in the standalone product.
 */
import { useSession } from './SessionContext';

export interface SiteOption { id: string; name: string; code?: string | null; isActive?: boolean }

export function useClinic() {
  const s = useSession();
  const availableClinics: SiteOption[] = s.sites.filter((x) => x.isActive).map((x) => ({ id: x.id, name: x.name, code: x.code, isActive: x.isActive }));
  const selectedClinicId: string | undefined = s.site?.id;
  return {
    selectedClinicId,
    selectedClinic: availableClinics.find((c) => c.id === selectedClinicId) ?? null,
    availableClinics,
    isAggregateView: false as boolean,
    setSelectedClinicId: (id: string) => s.selectSite(id),
  };
}
