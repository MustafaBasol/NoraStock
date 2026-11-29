/**
 * ConsumeLinkageFields.tsx — MyCustody consume modal: optional "External
 * reference" fields (type / id / group reference). Pure state helpers live in
 * ./consumeLinkage.
 */
import { useTranslation } from 'react-i18next';
import {
  EXTERNAL_GROUP_REF_MAX,
  EXTERNAL_REF_ID_MAX,
  EXTERNAL_REF_TYPE_MAX,
  externalRefIncomplete,
  type ConsumeLinkageState,
} from './consumeLinkage';

interface Props {
  value: ConsumeLinkageState;
  onChange: (next: ConsumeLinkageState) => void;
  disabled?: boolean;
}

const SMALL_LABEL_CLASS = 'block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1';
const INPUT_CLASS = 'w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white';

export function ConsumeExternalRefFields({ value, onChange, disabled }: Props) {
  const { t } = useTranslation(['inventory', 'common']);
  const incomplete = externalRefIncomplete(value);
  return (
    <div className="space-y-3" data-testid="consume-external-ref">
      <div>
        <label htmlFor="consume-external-ref-type" className={SMALL_LABEL_CLASS}>{t('inventory:custody.consume.fields.externalRefType')}</label>
        <input
          id="consume-external-ref-type"
          type="text"
          maxLength={EXTERNAL_REF_TYPE_MAX}
          value={value.externalRefType}
          onChange={(e) => onChange({ ...value, externalRefType: e.target.value })}
          disabled={disabled}
          aria-invalid={incomplete}
          placeholder={t('inventory:custody.consume.externalRefTypePlaceholder')}
          className={INPUT_CLASS}
        />
        {incomplete && <p className="text-xs text-red-600 dark:text-red-400 mt-1">{t('inventory:custody.consume.errors.externalRefTypeRequired')}</p>}
      </div>
      <div>
        <label htmlFor="consume-external-ref-id" className={SMALL_LABEL_CLASS}>{t('inventory:custody.consume.fields.externalRefId')}</label>
        <input
          id="consume-external-ref-id"
          type="text"
          maxLength={EXTERNAL_REF_ID_MAX}
          value={value.externalRefId}
          onChange={(e) => onChange({ ...value, externalRefId: e.target.value })}
          disabled={disabled}
          className={INPUT_CLASS}
        />
      </div>
      <div>
        <label htmlFor="consume-external-group-ref" className={SMALL_LABEL_CLASS}>{t('inventory:custody.consume.fields.externalGroupRef')}</label>
        <input
          id="consume-external-group-ref"
          type="text"
          maxLength={EXTERNAL_GROUP_REF_MAX}
          value={value.externalGroupRef}
          onChange={(e) => onChange({ ...value, externalGroupRef: e.target.value })}
          disabled={disabled}
          className={INPUT_CLASS}
        />
      </div>
    </div>
  );
}
