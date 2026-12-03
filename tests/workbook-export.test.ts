import assert from 'node:assert/strict';
import test from 'node:test';
import {buildWorkbook, workbookFilename, workbookSheets, type WorkbookRecord} from '../src/workbook.ts';

const startedAt = '2026-12-03T01:30:00Z';
const run = {started_at: startedAt, previous_at: null};
const visit: WorkbookRecord = {
  id: 'visita-ficticia', module: 'visitor', change: 'new', name: '=TEXTO FICTÍCIO', phone: '012345',
  sex: 'F', age: '36-59', plate: '', city_name: 'CIDADE FICTÍCIA', driver: '', company_name: '',
  vehicle_label: '', type_name: '', quantity: null, location: '', note: '', entry_at: startedAt, exit_at: null,
  created_name: 'EQUIPE DE TESTE', closed_name: null, canceled_at: null, canceled_name: null, cancel_reason: null,
  companions: [{sex: 'M', age: '5-15'}],
};

test('organiza dados, grupos, volumes numéricos e horários de Brasília em abas', async () => {
  const disposal: WorkbookRecord = {
    ...visit, id: 'descarte-ficticio', module: 'disposal', change: 'updated', quantity: 2.375, entry_at: null,
    companions: [], legacy: {sheet: 'Resíduos', row: 2, source_id: null, visit_date: '2025-02-02', entry_time: null,
      exit_time: '11:00:00', open_at_import: false, issues: ['Horário de entrada ausente'], entry_operator: '', exit_operator: ''},
  };
  const sheets = workbookSheets(run, [visit, disposal]);
  assert.deepEqual(sheets.map(sheet => sheet.sheet), ['Resumo', 'Visitantes', 'Descarte', 'Saída de Materiais', 'Pessoas a Serviço', 'Acompanhantes', 'Estufas']);
  const cell = (sheet: number, label: string) => {
    const index = sheets[sheet].data[3].findIndex(header => header && typeof header === 'object' && 'value' in header && header.value === label);
    assert.ok(index >= 0, label);
    return sheets[sheet].data[4][index] as {value?: unknown; type?: unknown};
  };
  assert.deepEqual(cell(1, 'Data de entrada').value, new Date('2026-12-02T00:00:00Z'));
  assert.equal(cell(1, 'Hora de entrada').value, 22.5 / 24);
  assert.equal(cell(1, 'Responsável').type, String);
  assert.equal(cell(1, 'Responsável').value, '=TEXTO FICTÍCIO');
  assert.equal(cell(1, 'Telefone').value, '012345');
  assert.equal(cell(1, 'Pessoas no grupo').value, 2);
  assert.equal(cell(5, 'ID do registro de visita').value, visit.id);
  assert.equal(cell(2, 'Quantidade (m³)').value, 2.375);
  assert.equal(cell(2, 'Hora de entrada').value, undefined);
  assert.equal(cell(2, 'Hora de saída').value, 11 / 24);
  assert.equal(cell(2, 'Data de saída').value, undefined);
  assert.equal(cell(2, 'Desde a última exportação').value, 'Alterado');
  assert.equal(workbookFilename(startedAt), 'Portaria_Digital_PMU_2026-12-02_22-30-00.xlsx');

  const blob = await buildWorkbook(run, [visit, disposal]);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [80, 75, 3, 4]);
});
