export type DashboardExcelCell =
  | undefined
  | string
  | number
  | {
      value: string | number
      formula?: string
      hyperlink?: string
      numberFormat?: string
    }
export interface DashboardExcelSheet {
  name: string
  header: string[]
  rows: DashboardExcelCell[][]
  summaryRows?: DashboardExcelCell[][]
  autoFilter?: boolean
}
