// ==UserScript==
// @name         Painel Fiscal - Atalhos
// @namespace    fiscal04
// @version      1.0.2
// @description  Aba lateral com atalhos para os sites em que os scripts do setor fiscal funcionam
// @match        *://*/*
// @updateURL    https://raw.githubusercontent.com/milkafdskkj/scripts-fiscal/main/painel-fiscal.user.js
// @downloadURL  https://raw.githubusercontent.com/milkafdskkj/scripts-fiscal/main/painel-fiscal.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @noframes
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* =====================  AJUSTES  ===================== */
  // Endereço onde ficam os scripts (o mesmo do @updateURL, sem o nome do arquivo)
  const BASE = 'https://raw.githubusercontent.com/milkafdskkj/scripts-fiscal/main/';

  // Para incluir um atalho: copie uma linha, troque os dados e aumente o @version.
  const ATALHOS = [
    { nome: 'NF-e em Massa',            site: 'SEFAZ-GO',        url: 'https://sefaz.go.gov.br/netaccess/000System/acessoRestrito/',                     arquivo: 'nfe-sefaz-massa.user.js' },
    { nome: 'Guias de DIFAL',           site: 'ARR Economia GO', url: 'https://arr.economia.go.gov.br/arr-www/view/entradaContribuinte.jsf',            arquivo: 'difal-go.user.js' },
    { nome: 'Relatório de Pendências',  site: 'Receita Federal', url: 'https://servicos.receitafederal.gov.br/servico/pendencias/#/analise-pendencias', arquivo: 'receita-relatorio-pendencias.user.js' },
    { nome: 'Cabeçalho do EFD-Reinf',   site: 'e-CAC',           url: 'https://www3.cav.receita.fazenda.gov.br/reinfweb/',                              arquivo: 'reinf-cabecalho.user.js' },
  ];
  /* ===================================================== */

  if (document.contentType !== 'text/html' || !document.body) return;

  const aqui = location.hostname;
  const ocultos = () => GM_getValue('ocultos', []);
  const criar = (tag, classe, texto) => {
    const e = document.createElement(tag);
    if (classe) e.className = classe;
    if (texto) e.textContent = texto;
    return e;
  };

  // Shadow DOM: o visual do site não altera o painel, nem o contrário
  const host = criar('div');
  host.id = 'painel-fiscal';
  const raiz = host.attachShadow({ mode: 'open' });
  const css = `
    :host { all: initial; }
    @media print { .caixa { display: none !important; } }
    * { box-sizing: border-box; font-family: "Segoe UI", Arial, sans-serif; }
    .caixa { position: fixed; left: 0; z-index: 2147483647; }
    .aba { writing-mode: vertical-rl; transform: rotate(180deg); border: 0; cursor: pointer; touch-action: none;
           background: #0f766e; color: #fff; font-size: 12px; font-weight: 600; padding: 12px 5px; border-radius: 8px 0 0 8px; }
    .aba:hover, .aba[aria-expanded="true"] { background: #115e59; }
    .painel { position: absolute; left: 34px; top: 0; width: 290px; background: #fff; color: #1f2937;
              border: 1px solid #cbd5e1; border-radius: 10px; box-shadow: 0 8px 24px rgba(0,0,0,.2); overflow: hidden; }
    .painel[hidden] { display: none; }
    .titulo { padding: 11px 14px; font-size: 14px; font-weight: 600; border-bottom: 1px solid #e2e8f0; }
    .linha { display: flex; align-items: center; border-bottom: 1px solid #f1f5f9; }
    .linha.atual { background: #f0fdfa; }
    .ir { flex: 1; padding: 9px 14px; text-decoration: none; color: inherit; }
    .ir:hover { background: #ecfdf5; }
    .nome { display: block; font-size: 13px; font-weight: 600; }
    .site { display: block; font-size: 12px; color: #475569; margin-top: 1px; }
    .att { padding: 6px 8px; margin-right: 8px; font-size: 12px; color: #0f766e; text-decoration: none; border-radius: 6px; }
    .att:hover { background: #ccfbf1; }
    .rodape { display: flex; justify-content: space-between; align-items: center; padding: 8px 14px; font-size: 12px; color: #475569; }
    .ocultar { border: 0; background: none; color: #475569; font-size: 12px; cursor: pointer; text-decoration: underline; padding: 2px; }
    :focus-visible { outline: 2px solid #14b8a6; outline-offset: -2px; }
  `;
  try {                                   // não é bloqueado pela política de segurança (CSP) dos sites
    const folha = new CSSStyleSheet();
    folha.replaceSync(css);
    raiz.adoptedStyleSheets = [folha];
    if (raiz.adoptedStyleSheets.length !== 1) throw new Error('sem folha');
  } catch (_) {
    raiz.append(criar('style', '', css));
  }

  const caixa = criar('div', 'caixa');
  const aba = criar('button', 'aba', 'Fiscal');
  aba.type = 'button';
  aba.title = 'Atalhos do setor fiscal (arraste para mover)';
  aba.setAttribute('aria-expanded', 'false');
  const painel = criar('div', 'painel');
  painel.hidden = true;
  painel.append(criar('div', 'titulo', 'Painel Fiscal'));

  const configurado = !/SEU.USUARIO/.test(BASE);
  for (const a of ATALHOS) {
    const linha = criar('div', 'linha' + (new URL(a.url).hostname === aqui ? ' atual' : ''));
    const ir = criar('a', 'ir');
    ir.href = a.url; ir.target = '_blank'; ir.rel = 'noopener noreferrer';
    ir.append(criar('span', 'nome', a.nome), criar('span', 'site', a.site));
    linha.append(ir);
    if (configurado && a.arquivo) {
      const att = criar('a', 'att', 'Atualizar');
      att.href = BASE + a.arquivo; att.target = '_blank'; att.rel = 'noopener noreferrer';
      att.title = 'Instalar a versão mais recente agora';
      linha.append(att);
    }
    painel.append(linha);
  }

  const rodape = criar('div', 'rodape');
  const versao = typeof GM_info !== 'undefined' ? GM_info.script.version : '';
  const ocultar = criar('button', 'ocultar', 'Ocultar neste site');
  ocultar.type = 'button';
  rodape.append(criar('span', '', 'Versão ' + versao), ocultar);
  painel.append(rodape);
  caixa.append(aba, painel);
  raiz.append(caixa);

  /* ---------- posição, abrir e fechar ---------- */
  const abrir = (sim) => {
    painel.hidden = !sim;
    aba.setAttribute('aria-expanded', String(sim));
    if (!sim) return;
    painel.style.top = '0px';             // sobe o painel se ele passar do fim da tela
    const sobra = painel.getBoundingClientRect().bottom - innerHeight + 8;
    if (sobra > 0) painel.style.top = -sobra + 'px';
  };
  const posicionar = (pct) => { caixa.style.top = Math.min(90, Math.max(1, pct)) + '%'; };
  posicionar(GM_getValue('posicao', 40));

  let arrasto = null;
  aba.addEventListener('pointerdown', (e) => {
    arrasto = { y: e.clientY, topo: caixa.getBoundingClientRect().top, moveu: false };
    aba.setPointerCapture(e.pointerId);
  });
  aba.addEventListener('pointermove', (e) => {
    if (!arrasto) return;
    const d = e.clientY - arrasto.y;
    if (!arrasto.moveu && Math.abs(d) < 5) return;
    if (!arrasto.moveu) { arrasto.moveu = true; abrir(false); }
    posicionar((arrasto.topo + d) / innerHeight * 100);
  });
  let ignorarClique = false;
  aba.addEventListener('pointerup', () => {
    if (arrasto && arrasto.moveu) {
      GM_setValue('posicao', parseFloat(caixa.style.top));
      ignorarClique = true;
      setTimeout(() => { ignorarClique = false; }, 0);
    }
    arrasto = null;
  });
  aba.addEventListener('pointercancel', () => { arrasto = null; });
  aba.addEventListener('click', () => { if (!ignorarClique) abrir(painel.hidden); });
  document.addEventListener('pointerdown', (e) => { if (!e.composedPath().includes(host)) abrir(false); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') abrir(false); });

  /* ---------- ocultar por site ---------- */
  ocultar.addEventListener('click', () => {
    GM_setValue('ocultos', [...new Set([...ocultos(), aqui])]);
    host.remove();
  });
  GM_registerMenuCommand('Mostrar o painel neste site', () => {
    GM_setValue('ocultos', ocultos().filter((h) => h !== aqui));
    if (!host.isConnected) document.body.append(host);
    abrir(true);
  });
  if (!ocultos().includes(aqui)) document.body.append(host);
})();
