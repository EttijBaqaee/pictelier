import type { BackendDistributionSettings, BackendProviderProfile } from '../lib/backendSettings'
import { t } from '../lib/i18n'

type Props = { settings: BackendDistributionSettings; profiles: BackendProviderProfile[];
  update: (settings: BackendDistributionSettings) => void; save: () => void }

export default function RequestLimits({ settings, profiles, update, save }: Props) {
  const control = (title: string, value: number | undefined, max: number, set: (n: number) => void, inherit = false) => (
    <label className="flex items-center justify-between gap-2 py-1.5 text-sm">
      <span className="min-w-0 break-all">{title}</span>
      <select value={value ?? 0} className="shrink-0 rounded-lg border border-gray-300/60 bg-white px-2 py-1.5 dark:bg-gray-900" onChange={e => set(Number(e.target.value))}>
        {inherit && <option value="0">{t('沿用默认值')}</option>}
        {Array.from({ length: max }, (_, i) => <option key={i + 1}>{i + 1}</option>)}
      </select>
    </label>
  )
  return <div className="mt-3 border-t border-gray-300/40 pt-2 dark:text-gray-200">
    {control(t('单任务并发请求数'), settings.maxRequestsPerTask ?? 2, 16, n => update({ ...settings, maxRequestsPerTask: n }))}
    {control(t('每个节点的默认并发上限'), settings.maxRequestsPerProvider ?? 4, 50, n => update({ ...settings, maxRequestsPerProvider: n }))}
    <p className="text-xs leading-5 text-gray-500 dark:text-gray-400">{t('同一节点的任务共享请求名额。串行协议仍逐张执行。')}</p>
    <details className="mt-3"><summary className="cursor-pointer text-sm">{t('单独设置节点上限')}</summary>
      {profiles.map(profile => <div key={profile.id}>{control(profile.remarkName || profile.name, settings.providerRequestLimits?.[profile.id], 50, n => {
        const limits = { ...settings.providerRequestLimits }
        if (n) limits[profile.id] = n
        else delete limits[profile.id]
        update({ ...settings, providerRequestLimits: limits })
      }, true)}</div>)}
    </details>
    <button className="mt-3 rounded-xl bg-blue-600 px-3 py-2 text-sm text-white" type="button" onClick={save}>{t('保存并发设置')}</button>
  </div>
}
