import {useEffect, useRef, useState} from 'react';
import {ArrowDownToLine, FileSpreadsheet} from 'lucide-react';
import {errorMessage, remoteRPC} from './api';
import {ErrorNotice} from './ui';
import type {WorkbookRecord, WorkbookRun, WorkbookSummary} from './workbook';

type WorkbookPage = {items: WorkbookRecord[]; next_position: number};
const numberFormat = new Intl.NumberFormat('pt-BR');

export function WorkbookExport({online}: {online: boolean}) {
  const running = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => () => running.current?.abort(), []);

  async function download() {
    if (running.current || !online) return;
    const controller = new AbortController();
    running.current = controller;
    setBusy(true);
    setError('');
    setMessage('Consultando os registros sincronizados…');
    try {
      const run = await remoteRPC<WorkbookRun>('pd_workbook_start');
      const records: WorkbookRecord[] = [];
      while (records.length < run.total) {
        controller.signal.throwIfAborted();
        const page = await remoteRPC<WorkbookPage>('pd_workbook_page', {
          export_id: run.export_id, after_position: records.length,
        });
        if (!page.items.length || page.next_position !== records.length + page.items.length || page.next_position > run.total) {
          throw new Error('A consulta retornou uma página incompleta. Gere a planilha novamente.');
        }
        records.push(...page.items);
        setMessage(`Consultados ${numberFormat.format(records.length)} de ${numberFormat.format(run.total)} registros…`);
      }
      controller.signal.throwIfAborted();
      setMessage('Montando o arquivo Excel…');
      const {buildWorkbook, workbookFilename} = await import('./workbook');
      const blob = await buildWorkbook(run, records);
      controller.signal.throwIfAborted();
      const summary = await remoteRPC<WorkbookSummary>('pd_workbook_complete', {export_id: run.export_id});
      controller.signal.throwIfAborted();

      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = workbookFilename(run.started_at);
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);

      const total = numberFormat.format(summary.total);
      setMessage(run.previous_at
        ? `${total} registros no arquivo. ${numberFormat.format(summary.added)} novos e ${numberFormat.format(summary.updated)} alterados desde a exportação de referência.`
        : `Planilha gerada com ${total} registros. Esta foi a primeira exportação.`);
    } catch (problem) {
      if (!controller.signal.aborted) {
        setMessage('');
        setError(errorMessage(problem));
      }
    } finally {
      running.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <div className="admin-content">
    <div className="page-heading">
      <div>
        <div className="eyebrow">ADMINISTRAÇÃO</div>
        <h1>Exportar planilha</h1>
        <p>Baixe o histórico atualizado da portaria e das estufas em um arquivo Excel.</p>
      </div>
      <div className="module-symbol"><FileSpreadsheet size={27} strokeWidth={1.5}/></div>
    </div>
    <ErrorNotice message={error}/>
    <section className="records-panel workbook-panel" aria-label="Planilha de movimentações" aria-busy={busy}>
      <p>Os registros sincronizados aparecem do mais antigo ao mais recente. Na aba Visitantes, os acompanhantes ficam abaixo do responsável de cada grupo.</p>
      <button className="button" type="button" onClick={download} disabled={busy || !online}>
        <ArrowDownToLine size={18}/>{busy ? 'Preparando planilha…' : 'Baixar planilha atualizada'}
      </button>
      {!online && <p>Conecte-se à internet para gerar a planilha.</p>}
      <p role="status" className="workbook-status">{message}</p>
    </section>
  </div>;
}
