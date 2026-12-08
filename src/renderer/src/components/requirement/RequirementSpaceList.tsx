import { RequirementHistoryList } from "./RequirementHistoryList"

type ListProps = React.ComponentProps<typeof RequirementHistoryList>
type SpaceListProps = Omit<
  ListProps,
  "sourceFilter" | "serverTotal" | "serverPage" | "onServerPageChange" | "systemId"
> & {
  total?: number
  page: number
  onPageChange: (page: number) => void
}

export function RequirementSpaceList({
  total,
  page,
  onPageChange,
  ...listProps
}: SpaceListProps): React.JSX.Element {
  return (
    <RequirementHistoryList
      {...listProps}
      sourceFilter="space"
      systemId={null}
      serverTotal={total}
      serverPage={page}
      onServerPageChange={onPageChange}
    />
  )
}
