import { StructureFolderIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  ControlTreePending,
  EndGrant,
  GrantList,
  PartSwitch,
  RecordList,
} from './control-tree-section'
import type { GroupDef, RowDef, SectionDef } from './model'
import { group } from './section-group'
import { useControlTree } from './use-control-tree'

/** Settings › Control tree: what of Kettu agents see and did. */
export function useControlTreeSection(): SectionDef {
  const { t } = useTranslation('settings')
  const data = useControlTree()
  const named = (id: 'parts' | 'grants' | 'record'): GroupDef => ({
    ...group(id, t(`controlTree.${id}.title`)),
    description: t(`controlTree.${id}.description`),
  })
  const { state, records } = data
  const rows: RowDef[] =
    state && records
      ? [
          ...state.roots.map(({ root, enabled }): RowDef => ({
            id: `part-${root}`,
            setting: 'control-tree.parts',
            item: {
              name: t(`controlTree.roots.${root}.name`),
              description: t(`controlTree.roots.${root}.hint`),
            },
            group: named('parts'),
            render: () => <PartSwitch root={root} enabled={enabled} onState={data.put} />,
          })),
          {
            id: 'grants',
            setting: 'control-tree.grants',
            group: {
              ...named('grants'),
              actions: state.grants.length > 1 ? <EndGrant grant={null} /> : undefined,
              card: () => <GrantList grants={state.grants} />,
            },
            layout: 'custom',
            render: () => null,
          },
          {
            id: 'record',
            setting: 'control-tree.record',
            group: {
              ...named('record'),
              card: () => (
                <RecordList records={records} more={data.more} loadMore={data.loadMore} />
              ),
            },
            layout: 'custom',
            render: () => null,
          },
        ]
      : []
  return {
    id: 'control-tree',
    title: t('sections.control-tree'),
    description: t('pages.control-tree'),
    icon: StructureFolderIcon,
    rows,
    footer: rows.length === 0 && <ControlTreePending data={data} />,
  }
}
