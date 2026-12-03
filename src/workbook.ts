import writeXlsxFile, {type Cell, type CellObject, type Row, type Sheet} from 'write-excel-file/universal';
import {getCellAddress, getOrderOfSiblings, insertElementMarkupAccordingToOrderOfSiblings} from 'write-excel-file/utility';
import {recordStatus, type Entry} from './domain.ts';
import {movementNames, originNames, type Movement} from './greenhouse.ts';

type Change = 'new' | 'updated' | 'unchanged';
type PortariaRecord = Pick<Entry, 'id' | 'module' | 'name' | 'sex' | 'age' | 'city_name' | 'phone' | 'plate' |
  'driver' | 'company_name' | 'vehicle_label' | 'type_name' | 'quantity' | 'location' | 'note' | 'entry_at' |
  'exit_at' | 'created_name' | 'closed_name' | 'canceled_at' | 'canceled_name' | 'cancel_reason' | 'companions' | 'legacy'>;
type GreenhouseRecord = Omit<Movement, 'plant_id'> & {module: 'greenhouse'; canceled_name: string | null; created_at?: string};
export type WorkbookRecord = (PortariaRecord | GreenhouseRecord) & {change: Change};
export type WorkbookRun = {export_id: string; started_at: string; previous_at: string | null; total: number};
export type WorkbookSummary = {total: number; added: number; updated: number};
type WorkbookSheet = Sheet<Blob> & {companionRows?: ReadonlySet<number>};

const titleStyle = {backgroundColor: '#2C3A2A', textColor: '#FFFFFF', fontWeight: 'bold', alignVertical: 'center'} as const;
const subtitleStyle = {backgroundColor: '#E9EFE3', textColor: '#394B36', alignVertical: 'center'} as const;
const headerStyle = {...titleStyle, backgroundColor: '#455B3F', wrap: true, height: 31};
const changeNames = {new: 'Novo', updated: 'Alterado', unchanged: 'Sem alteração'};
const dateFormat = 'dd/mm/yyyy';
const clockFormat = 'hh:mm:ss';
const momentFormat = `${dateFormat} ${clockFormat}`;
const localMoment = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function excelDate(day?: string | null) {
  return day ? new Date(`${day}T00:00:00Z`) : null;
}

function excelTime(clock?: string | null) {
  if (!clock) return null;
  const [hour, minute, second = 0] = clock.split(':').map(Number);
  return (hour * 3600 + minute * 60 + second) / 86400;
}

function dateAndTime(instant: string | null, legacyDay?: string | null, legacyTime?: string | null) {
  const [day, clock] = instant ? localMoment.format(new Date(instant)).split(' ') : [legacyDay, legacyTime];
  return [excelDate(day), excelTime(clock)] as const;
}

function excelMoment(instant: string | null) {
  return instant ? new Date(`${localMoment.format(new Date(instant)).replace(' ', 'T')}Z`) : null;
}

export function workbookFilename(startedAt: string) {
  const [day, clock] = localMoment.format(new Date(startedAt)).split(' ');
  return `Portaria_Digital_PMU_${day}_${clock.replaceAll(':', '-')}.xlsx`;
}

type Column<T> = {
  label: string;
  width: number;
  value: (row: T) => string | number | Date | null | undefined;
  format?: string;
  wrap?: boolean;
};

function textCell(value: string, style: Omit<CellObject, 'value' | 'type'> = {}): CellObject {
  return {value, type: String, ...style};
}

function band(title: string, width: number, style: Omit<CellObject, 'value' | 'type'>): Row {
  return [textCell(title, {...style, columnSpan: width})];
}

function tableSheet<T>(sheet: string, description: string, columns: Column<T>[], rows: T[], isCompanion?: (row: T) => boolean): WorkbookSheet {
  if (rows.length > 1_048_572) throw new Error(`A aba ${sheet} ultrapassa o limite de linhas do Excel.`);
  const data: Row[] = [
    [], band(sheet, columns.length, {...titleStyle, fontSize: 14, height: 28}),
    band(description, columns.length, {...subtitleStyle, height: 23}),
    columns.map(column => textCell(column.label, headerStyle)),
  ];
  const companionRows = new Set<number>();
  for (const [index, row] of rows.entries()) {
    let backgroundColor = index % 2 ? '#F1F5ED' : '#FFFFFF';
    if (isCompanion) {
      const companion = isCompanion(row);
      if (companion) companionRows.add(data.length);
      backgroundColor = companion ? '#FAFBF8' : '#E9EFE3';
    }
    data.push(columns.map(column => {
      const value = column.value(row);
      const style = {backgroundColor, wrap: column.wrap, alignVertical: 'top'} as const;
      if (typeof value === 'string') return textCell(value, style);
      return value == null ? style : {...style, value, format: column.format};
    }));
  }
  return {sheet, columns: columns.map(({width}) => ({width})), data, stickyRowsCount: 4, showGridLines: false, companionRows};
}

function portariaRow(record: PortariaRecord & {change: Change}) {
  const [entryDay, entryTime] = dateAndTime(record.entry_at, record.legacy?.visit_date, record.legacy?.entry_time);
  // Legacy entry dates do not establish the day of an incomplete exit.
  const [exitDay, exitTime] = dateAndTime(record.exit_at, null, record.legacy?.exit_time);
  return {record, entryDay, entryTime, exitDay, exitTime};
}

type PortariaRow = ReturnType<typeof portariaRow>;
type VisitorRow = PortariaRow & {companion: Entry['companions'][number] | null; position: number};

function compareEntry(left: PortariaRow, right: PortariaRow) {
  const leftDay = left.entryDay?.getTime() ?? Number.MAX_SAFE_INTEGER;
  const rightDay = right.entryDay?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return leftDay - rightDay || (left.entryTime ?? 1) - (right.entryTime ?? 1);
}

const entryColumns: Column<PortariaRow>[] = [
  {label: 'Data de entrada', width: 17, format: dateFormat, value: row => row.entryDay},
  {label: 'Hora de entrada', width: 17, format: clockFormat, value: row => row.entryTime},
];

const statusColumns: Column<PortariaRow>[] = [
  {label: 'Situação', width: 19, value: ({record}) => recordStatus(record)},
  {label: 'Desde a última exportação', width: 23, value: ({record}) => changeNames[record.change]},
];

const detailColumns: Column<PortariaRow>[] = [
  {label: 'Data de saída', width: 16, format: dateFormat, value: row => row.exitDay},
  {label: 'Hora de saída', width: 16, format: clockFormat, value: row => row.exitTime},
  {label: 'Operador de entrada', width: 29, value: ({record}) => record.created_name},
  {label: 'Operador de saída', width: 29, value: ({record}) => record.closed_name},
  {label: 'Observações', width: 44, wrap: true, value: ({record}) => record.note},
  {label: 'Cancelado em', width: 23, format: momentFormat, value: ({record}) => excelMoment(record.canceled_at)},
  {label: 'Cancelado por', width: 29, value: ({record}) => record.canceled_name},
  {label: 'Motivo do cancelamento', width: 37, wrap: true, value: ({record}) => record.cancel_reason},
  {label: 'Origem do registro', width: 21, value: ({record}) => record.legacy ? 'Arquivo legado' : 'Portaria Digital'},
  {label: 'Aba do legado', width: 27, value: ({record}) => record.legacy?.sheet},
  {label: 'Linha do legado', width: 17, value: ({record}) => record.legacy?.row},
  {label: 'Pendências do legado', width: 51, wrap: true, value: ({record}) => record.legacy?.issues.join(' | ')},
];

const recordId: Column<PortariaRow> = {label: 'ID do registro', width: 40, value: ({record}) => record.id};

function groupDetails(columns: Column<PortariaRow>[]): Column<VisitorRow>[] {
  return columns.map(column => ({...column, value: row => row.companion ? null : column.value(row)}));
}

const visitorColumns: Column<VisitorRow>[] = [
  ...entryColumns,
  {label: 'Participante', width: 21, value: row => row.companion ? `Acompanhante ${row.position}` : 'Responsável'},
  {label: 'Responsável do grupo', width: 33, value: ({record}) => record.name},
  {label: 'Cidade do grupo', width: 27, value: ({record}) => record.city_name},
  {label: 'Sexo', width: 14, value: ({record, companion}) => (companion ?? record).sex},
  {label: 'Faixa etária', width: 16, value: ({record, companion}) => (companion ?? record).age},
  ...groupDetails([
    {label: 'Telefone', width: 22, value: ({record}) => record.phone},
    {label: 'Placa', width: 14, value: ({record}) => record.plate},
    {label: 'Acompanhantes registrados', width: 23, value: ({record}) => record.companions.length},
    {label: 'Pessoas no grupo', width: 18, value: ({record}) => record.companions.length + 1},
  ]),
  ...statusColumns, ...groupDetails(detailColumns), recordId,
];

const vehicleColumns: Column<PortariaRow>[] = [
  {label: 'Condutor', width: 33, value: ({record}) => record.driver || record.name},
  {label: 'Placa', width: 14, value: ({record}) => record.plate},
  {label: 'Empresa', width: 34, value: ({record}) => record.company_name},
  {label: 'Veículo', width: 27, value: ({record}) => record.vehicle_label},
];

function loadColumns(disposal: boolean): Column<PortariaRow>[] {
  return [
    ...vehicleColumns,
    {label: disposal ? 'Tipo de resíduo' : 'Tipo de material', width: 28, value: ({record}) => record.type_name},
    {label: 'Quantidade (m³)', width: 19, format: '#,##0.###', value: ({record}) => record.quantity},
    {label: disposal ? 'Origem da coleta' : 'Destino', width: 35, wrap: true, value: ({record}) => record.location},
  ];
}

const greenhouseColumns: Column<GreenhouseRecord & {change: Change}>[] = [
  {label: 'Data', width: 16, format: dateFormat, value: row => excelDate(row.day)},
  {label: 'Planta', width: 32, value: row => row.plant_name},
  {label: 'Movimentação', width: 21, value: row => movementNames[row.kind]},
  {label: 'Quantidade (unidades)', width: 22, format: '#,##0', value: row => row.quantity},
  {label: 'Origem', width: 26, value: row => row.origin ? originNames[row.origin] : ''},
  {label: 'Destino ou motivo', width: 36, wrap: true, value: row => row.destination},
  {label: 'Situação', width: 17, value: row => row.canceled_at ? 'Cancelada' : 'Registrada'},
  {label: 'Desde a última exportação', width: 23, value: row => changeNames[row.change]},
  {label: 'Registrado por', width: 28, value: row => row.created_name},
  {label: 'Observações', width: 42, wrap: true, value: row => row.note},
  {label: 'Cancelado em', width: 23, format: momentFormat, value: row => excelMoment(row.canceled_at)},
  {label: 'Cancelado por', width: 28, value: row => row.canceled_name},
  {label: 'Motivo do cancelamento', width: 35, wrap: true, value: row => row.cancel_reason},
  {label: 'ID do registro', width: 40, value: row => row.id},
];

const sections = {
  disposal: {name: 'Descarte', description: 'Recebimento de resíduos e volume registrado em m³.', columns: loadColumns(true)},
  material: {name: 'Saída de Materiais', description: 'Retirada de materiais e volume registrado em m³.', columns: loadColumns(false)},
  service: {name: 'Pessoas a Serviço', description: 'Entradas e saídas de prestadores e veículos de serviço.', columns: vehicleColumns},
};

function summarySheet(run: Pick<WorkbookRun, 'started_at' | 'previous_at'> | null, counts: (WorkbookSummary & {name: string})[], companions: number): Sheet<Blob> {
  const total = counts.reduce((sum, item) => ({
    total: sum.total + item.total, added: sum.added + item.added, updated: sum.updated + item.updated,
  }), {total: 0, added: 0, updated: 0});
  const columns = [{width: 33}, {width: 26}, {width: 19}, {width: 19}, {width: 22}];
  const data: Row[] = [
    [], band('Portaria Digital · PMU', columns.length, {...titleStyle, fontSize: 14, height: 29}),
    band('Parque Municipal Roberto Pereira Inocêncio · Rio das Ostras', columns.length, {...subtitleStyle, height: 24}),
    [],
    [textCell('Exportação iniciada em'), run ? {value: excelMoment(run.started_at)!, format: momentFormat} : 'Modelo de exportação'],
    [textCell('Exportação de referência'), run?.previous_at ? {value: excelMoment(run.previous_at)!, format: momentFormat} : 'Sem exportação anterior'],
    [textCell('Fuso horário'), 'Brasília'],
    [],
    ['Módulo', 'Registros na planilha', 'Novos', 'Alterados', 'Sem alteração'].map(label => textCell(label, headerStyle)),
    ...counts.map((item, i) => [item.name, item.total, item.added, item.updated, item.total - item.added - item.updated]
      .map(value => ({value, backgroundColor: i % 2 ? '#F1F5ED' : '#FFFFFF'}))),
    ['Total de movimentações', total.total, total.added, total.updated, total.total - total.added - total.updated]
      .map(value => ({value, ...subtitleStyle, fontWeight: 'bold' as const})),
    [],
    [textCell('Acompanhantes registrados'), companions],
    [],
    band('Novos são os registros ausentes da exportação de referência. Na primeira exportação, todos entram como novos.', columns.length, {wrap: true, height: 29}),
    band('Alterados incluem saídas, correções e cancelamentos. Campos ausentes no histórico ficam em branco.', columns.length, {wrap: true, height: 29}),
  ];
  return {sheet: 'Resumo', columns, data, showGridLines: false};
}

export function workbookSheets(run: Pick<WorkbookRun, 'started_at' | 'previous_at'> | null, records: WorkbookRecord[]): WorkbookSheet[] {
  const rows = {visitor: [] as PortariaRow[], disposal: [] as PortariaRow[], material: [] as PortariaRow[], service: [] as PortariaRow[]};
  const greenhouse: (GreenhouseRecord & {change: Change})[] = [];
  for (const record of records) {
    if (record.module === 'greenhouse') {
      greenhouse.push(record);
      continue;
    }
    rows[record.module].push(portariaRow(record));
  }
  Object.values(rows).forEach(entries => entries.sort(compareEntry));
  greenhouse.sort((left, right) => left.day.localeCompare(right.day) ||
    (left.created_at ?? '').localeCompare(right.created_at ?? ''));

  const visitors: VisitorRow[] = rows.visitor.flatMap(row => [
    {...row, companion: null, position: 0},
    ...row.record.companions.map((companion, index) => ({...row, companion, position: index + 1})),
  ]);
  const counts = (name: string, items: {change: Change}[]) => ({
    name, total: items.length, added: items.filter(item => item.change === 'new').length,
    updated: items.filter(item => item.change === 'updated').length,
  });
  const modules = Object.keys(sections) as (keyof typeof sections)[];
  const summaries = [
    counts('Visitantes', rows.visitor.map(row => row.record)),
    ...modules.map(module => counts(sections[module].name, rows[module].map(row => row.record))),
    counts('Estufas', greenhouse),
  ];

  const portariaSheets = modules.map(module => {
    const section = sections[module];
    return tableSheet(section.name, section.description,
      [...entryColumns, ...section.columns, ...statusColumns, ...detailColumns, recordId], rows[module]);
  });
  return [summarySheet(run, summaries, visitors.length - rows.visitor.length),
    tableSheet('Visitantes', 'Os acompanhantes aparecem abaixo do responsável de cada grupo.',
      visitorColumns, visitors, row => row.companion !== null),
    ...portariaSheets,
    tableSheet('Estufas', 'Produção, chegadas, saídas e saldos iniciais registrados nas estufas.', greenhouseColumns, greenhouse),
  ];
}

export function buildWorkbook(run: Pick<WorkbookRun, 'started_at' | 'previous_at'> | null, records: WorkbookRecord[]) {
  const sheets = workbookSheets(run, records);
  const worksheetElements = getOrderOfSiblings('xl/worksheets/sheet{id}.xml', 'worksheet');
  const styleElements = getOrderOfSiblings('xl/styles.xml', 'styleSheet');
  if (!worksheetElements || !styleElements) throw new Error('Não foi possível preparar a estrutura do Excel.');
  return writeXlsxFile(sheets, {
    fontFamily: 'Calibri', fontSize: 10,
    features: [{files: {transform: {
      'xl/worksheets/sheet{id}.xml': {
        transformElementAttributes(tagName, attributes, index, _options, {sheetIndex}) {
          if (tagName === 'row' && index !== undefined && sheets[sheetIndex].companionRows?.has(index)) {
            return {...attributes, outlineLevel: 1};
          }
          return attributes;
        },
        transform(xml, _options, {sheetIndex}) {
          if (sheetIndex === 0) return xml;
          const sheet = sheets[sheetIndex];
          const end = getCellAddress(sheet.data.length - 1, sheet.columns!.length - 1);
          const filtered = insertElementMarkupAccordingToOrderOfSiblings(xml, `<autoFilter ref="A4:${end}"/>`,
            worksheetElements, 'worksheet');
          if (!sheet.companionRows?.size) return filtered;
          const outlined = insertElementMarkupAccordingToOrderOfSiblings(filtered,
            '<sheetPr><outlinePr summaryBelow="0"/></sheetPr>', worksheetElements, 'worksheet');
          return insertElementMarkupAccordingToOrderOfSiblings(outlined,
            '<sheetFormatPr defaultRowHeight="15" outlineLevelRow="1"/>', worksheetElements, 'worksheet');
        },
      },
      'xl/styles.xml': {
        transform(xml) {
          const withStyleBase = insertElementMarkupAccordingToOrderOfSiblings(xml,
            '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
            styleElements, 'styleSheet');
          return insertElementMarkupAccordingToOrderOfSiblings(withStyleBase,
            '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
            styleElements, 'styleSheet');
        },
      },
    }}}],
  }).toBlob();
}
