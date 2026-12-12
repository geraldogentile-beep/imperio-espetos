import { Fragment, useState, useEffect, useCallback, useRef } from "react";
import { authFetch } from "./auth.js";
import { impressora, ehCelular } from "./bluetoothPrinter.js";

const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || "http://localhost:3000";

// ── DESIGN TOKENS ─────────────────────────────────────────────
const T = {
  cream:   "#FAFAF8",
  wine:    "#8B2635",
  wineD:   "#6B1A28",
  wineL:   "#F5E8EA",
  amber:   "#D4842A",
  amberL:  "#FDF3E7",
  gray:    "#6B6560",
  grayL:   "#F2F1EF",
  grayLL:  "#F8F7F5",
  dark:    "#1C1917",
  white:   "#FFFFFF",
  green:   "#2D7A4F",
  greenL:  "#E8F5EE",
  red:     "#C0392B",
  redL:    "#FEE8E6",
  blue:    "#1D4ED8",
  blueL:   "#EFF6FF",
  purple:  "#6D28D9",
  purpleL: "#EDE9FE",
  shadow:  "0 2px 16px rgba(28,25,23,0.07)",
  shadowM: "0 4px 24px rgba(28,25,23,0.1)",
  radius:  "16px",
  radiusS: "10px",
  radiusL: "24px",
};
const POLLING_INTERVAL = 8000;
const DIAS_SEMANA = ["Domingo","Segunda","Terça","Quarta","Quinta","Sexta","Sábado"];

const STATUS_CONFIG = {
  novo:       { label: "Novo",       color: "#f59e0b", bg: "#fef3c7", icon: "🔔" },
  preparando: { label: "Preparando", color: "#3b82f6", bg: "#dbeafe", icon: "🔥" },
  entrega:    { label: "Na entrega", color: "#8b5cf6", bg: "#ede9fe", icon: "🛵" },
  entregue:   { label: "Entregue",   color: "#10b981", bg: "#d1fae5", icon: "✅" },
  cancelado:  { label: "Cancelado",  color: "#ef4444", bg: "#fee2e2", icon: "❌" },
};

// Identidade de uma venda do salao. O servidor nunca guardou o campo "id" do
// painel (o schema descarta), entao toda venda vinda dele tinha id undefined:
// clicar numa abria todas, e excluir uma tirava todas da tela.
const chaveVenda = (v) => String(v?._id || v?.id || "");
// Momento em que o pedido "fechou" para o caixa: a entrega. Pedido feito antes
// do "Fechar caixa" e entregue depois entra no caixa seguinte. Pedido antigo,
// sem entregueEm, conta pelo horario em que foi feito.
function momentoEntrega(p) { return new Date(p.entregueEm || p.horario); }
// O bot nao pergunta a forma de pagamento; o caixa marca no cartao do pedido.
// Credito e debito vao separados na nota fiscal (contadora, 27/11/2026). Para o
// caixa os dois continuam sendo "cartao": o servidor grava pagamento "cartao"
// e a modalidade no campo cartao.
const FORMAS_DELIVERY = [["pix", "🟢 Pix"], ["credito", "💳 Crédito"], ["debito", "💳 Débito"], ["dinheiro", "💵 Dinheiro"]];
// Pedido antigo marcado so como "cartao" (antes da separacao) continua aparecendo
const formaDoPedido = p => (p?.pagamento === "cartao" ? (p.cartao || "cartao") : (p?.pagamento || ""));
const rotuloForma = k => (k === "cartao" ? "💳 Cartão" : (FORMAS_DELIVERY.find(([f]) => f === k) || [])[1] || "");

const DEFAULT_CONFIG = {
  nomeEstabelecimento: "Império dos Espetos e Grill",
  nomeAgente: "Imperador",
  taxaEntrega: 5.00,
  tempoEntregaMin: 30,
  tempoEntregaMax: 45,
  horarioFuncionamento: {
    0: { aberto: false, abertura: "18:00", fechamento: "23:00" },
    1: { aberto: false, abertura: "18:00", fechamento: "23:00" },
    2: { aberto: true,  abertura: "18:00", fechamento: "23:00" },
    3: { aberto: true,  abertura: "18:00", fechamento: "23:00" },
    4: { aberto: true,  abertura: "18:00", fechamento: "23:00" },
    5: { aberto: true,  abertura: "17:00", fechamento: "00:00" },
    6: { aberto: true,  abertura: "17:00", fechamento: "00:00" },
  },
  mensagensAutomaticas: {
    ativo: true,
    preparando: "👨‍🍳 Seu pedido *#{id}* está sendo preparado! 🔥",
    entrega:    "🛵 Seu pedido *#{id}* saiu para entrega!",
    entregue:   "✅ Pedido *#{id}* entregue! Obrigado, {cliente}! 🍢",
    cancelado:  "❌ Seu pedido *#{id}* foi cancelado.",
  },
  fidelidade: {
    ativo: true,
    pedidosParaGanhar: 5,
    brinde: "1 espetinho grátis",
    mensagemGanhou: "🎉 Parabéns {cliente}! Você ganhou *{brinde}*! Mencione no próximo pedido 😄",
  },
  avaliacao: {
    ativo: true,
    delayMinutos: 10,
    mensagem: "Olá {cliente}! Como foi seu pedido? Responda com uma nota de *1 a 5* ⭐",
    mensagemObrigado: "Obrigado pela avaliação, {cliente}! 💛",
  },
};

// ── HELPERS ───────────────────────────────────────────────────
const TAXA_ENTREGA_PADRAO = 5;
// Abre janela de impressao verificando bloqueio de popup.
// Antes: window.open devolvia null (iOS/Safari, bloqueador ativo) e o
// win.document.write seguinte lancava TypeError. Em imprimirCozinha e no
// fechamento isso acontecia DEPOIS de gravar a venda, travando a UI no meio.
// ── FILA DE IMPRESSÃO ─────────────────────────────────────────
// A termica fica pareada num aparelho so (o caixa). Quem nao alcanca ela
// manda o ticket para o servidor; a estacao imprime.
const CHAVE_ESTACAO = "imperio_estacao_impressao";

// Ligada por padrao em quem ja pareou a impressora — se depender de alguem
// lembrar de ativar, os tickets ficam parados na fila.
function estacaoLigada() {
  // A estacao e o notebook do caixa; o celular so assume em emergencia
  if (ehCelular()) return impressora.emEmergencia();
  try {
    const v = localStorage.getItem(CHAVE_ESTACAO);
    if (v === null) return impressora.temDispositivoSalvo();
    return v === "1";
  } catch { return false; }
}
function setEstacaoLigada(ligada) {
  try { localStorage.setItem(CHAVE_ESTACAO, ligada ? "1" : "0"); } catch {}
}

async function enfileirarImpressao(tipo, dados) {
  const r = await authFetch(BACKEND_URL + "/impressao", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tipo, dados }),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error(d.erro || "Falha ao enviar para a impressora do caixa");
  }
  return r.json();
}

const IMPRIMIR_AQUI = {
  cozinha:  (d) => impressora.imprimirComanda(d),
  recibo:   (d) => impressora.imprimirRecibo(d),
  delivery: (d) => impressora.imprimirPedidoDelivery(d),
};

// Imprime na termica deste aparelho se ela esta conectada; se nao, o ticket
// vai para a fila do servidor e sai quando a impressora voltar (a estacao do
// caixa puxa a fila). Antes, com a impressora fora do ar, o app tentava
// direto, falhava e abria a janela do navegador: o "enviar para a cozinha"
// nao saia na termica nem depois que ela reconectava.
// Devolve { via: "local" | "fila" }. So lanca erro se nada deu certo.
async function imprimirOuEnfileirar(tipo, dados) {
  const aqui = async () => {
    try { await IMPRIMIR_AQUI[tipo](dados); return true; }
    catch (e) { if (e?.semConexao) return false; throw e; }
  };
  if (impressora.isConnected() && await aqui()) return { via: "local" };

  const temImpressora = impressora.temDispositivoSalvo();
  // Aparelho com impressora mas que nao e a estacao: ninguem puxaria a fila
  // por ele, entao espera a impressora voltar aqui mesmo.
  if (temImpressora && !estacaoLigada() && await impressora.garantirConexao() && await aqui()) {
    return { via: "local" };
  }
  try {
    await enfileirarImpressao(tipo, dados);
    if (temImpressora) impressora.reconectarAuto().catch(() => {});
    return { via: "fila", aguardandoImpressora: temImpressora };
  } catch (e) {
    // Servidor fora: ultima chance na termica deste aparelho
    if (temImpressora && await impressora.garantirConexao() && await aqui()) return { via: "local" };
    throw e;
  }
}

function abrirJanelaImpressao(dimensoes = "width=400,height=600") {
  const win = window.open("", "_blank", dimensoes);
  if (!win) {
    alert("Nao foi possivel abrir a janela de impressao. Libere os pop-ups para este site nas configuracoes do navegador.");
    return null;
  }
  return win;
}

function calcTotal(itens = [], desconto = 0, taxa = TAXA_ENTREGA_PADRAO) {
  return itens.reduce((s, i) => s + (i.qty || 1) * i.preco, 0) + (Number(taxa) || 0) - (desconto || 0);
}
// O backend ja grava o total com a taxa vigente na hora do pedido.
// Esse valor e a fonte da verdade — recalcular no cliente com taxa fixa
// fazia o painel divergir do que foi realmente cobrado do cliente.
function totalPedido(pedido, taxa = TAXA_ENTREGA_PADRAO) {
  const t = Number(pedido?.total);
  if (Number.isFinite(t) && t > 0) return t;
  return calcTotal(pedido?.itens || [], pedido?.desconto || 0, taxa);
}
function horaFmt(iso) { return new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }); }
function dataFmt(iso) { return new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit" }); }
function dtFmt(iso) { return dataFmt(iso) + " às " + horaFmt(iso); }
function tempoAtras(iso) {
  const m = Math.floor((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return "agora"; if (m < 60) return m + "min atrás";
  if (m < 1440) return Math.floor(m / 60) + "h atrás"; return Math.floor(m / 1440) + "d atrás";
}
function iniciais(nome) { return nome.split(" ").slice(0, 2).map(x => x[0]).join("").toUpperCase(); }
function corAvatar(nome) {
  const cores = ["#7b1a0a","#1d4ed8","#065f46","#7c3aed","#b45309","#be185d","#0e7490"];
  let h = 0; for (const x of nome) h = x.charCodeAt(0) + ((h << 5) - h);
  return cores[Math.abs(h) % cores.length];
}

// ── COMPONENTES BASE ──────────────────────────────────────────
function Badge({ status }) {
  const c = STATUS_CONFIG[status] || STATUS_CONFIG.novo;
  return <span style={{ background: c.bg, color: c.color, border: `1px solid ${c.color}40`, borderRadius: 20, padding: "3px 10px", fontSize: 11, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 3, fontFamily:"'DM Sans',sans-serif" }}>{c.icon} {c.label}</span>;
}

// O que conta como espeto na casa: usado no agrupamento "Espetos" do salao e
// na chavinha do lanche montado (assim a dona nao precisa marcar categoria).
const CATEGORIAS_ESPETO = ["Tradicionais", "Especiais", "Doces", "Churrasco Grego"];
// Lanche e base + espeto por natureza: o preco cadastrado nele e a base (pao,
// molhos, salada) e o cliente escolhe o espeto, que soma. Vale por si so, sem
// chavinha nem cadastro: quem se chama "Lanche..." ja entra assim.
function ehLanche(item) {
  return /^\s*lanche/i.test(item?.nome || "");
}
// De quais categorias sai a escolha do espeto
function categoriasDeEspeto(cardapio, exceto) {
  const existentes = [...new Set((cardapio || []).map(i => i.categoria || i.cat).filter(Boolean))];
  const espetos = existentes.filter(c => CATEGORIAS_ESPETO.includes(c) && c !== exceto);
  return espetos.length ? espetos : existentes.filter(c => c !== exceto);
}

function Toggle({ value, onChange, label, sub }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 0" }}>
      <div>
        <div style={{ fontSize: 14, fontWeight: 500, color: T.dark, fontFamily:"'DM Sans',sans-serif" }}>{label}</div>
        {sub && <div style={{ fontSize: 12, color: T.gray, marginTop: 2 }}>{sub}</div>}
      </div>
      <div onClick={() => onChange(!value)} style={{ width: 48, height: 28, borderRadius: 14, background: value ? T.wine : T.grayL, cursor: "pointer", position: "relative", transition: "background 0.25s", flexShrink: 0, boxShadow: value ? `0 2px 8px ${T.wine}40` : "none" }}>
        <div style={{ position: "absolute", top: 4, left: value ? 24 : 4, width: 20, height: 20, borderRadius: "50%", background: T.white, transition: "left 0.25s", boxShadow: "0 1px 4px rgba(0,0,0,0.15)" }} />
      </div>
    </div>
  );
}

function Metrica({ icon, label, valor, sub, cor }) {
  return (
    <div style={{ background: T.white, borderRadius: T.radius, padding: "16px", flex: 1, minWidth: 110, boxShadow: T.shadow, border: `1px solid ${T.grayL}`, position: "relative", overflow: "hidden" }}>
      <div style={{ position: "absolute", top: 0, left: 0, right: 0, height: 3, background: cor, borderRadius: "16px 16px 0 0" }} />
      <div style={{ fontSize: 22, marginBottom: 8 }}>{icon}</div>
      <div style={{ fontSize: 18, fontWeight: 700, color: T.dark, fontFamily:"'DM Sans',sans-serif", lineHeight:1 }}>{valor}</div>
      <div style={{ fontSize: 11, color: T.gray, marginTop: 4, textTransform:"uppercase", letterSpacing:0.5 }}>{label}</div>
      {sub && <div style={{ fontSize: 11, color: cor, fontWeight: 600, marginTop: 4 }}>{sub}</div>}
    </div>
  );
}

function Barra({ label, valor, maximo, destaque }) {
  const pct = maximo > 0 ? (valor / maximo) * 100 : 0;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, flex: 1 }}>
      <div style={{ fontSize: 10, fontWeight: 600, color: destaque ? T.wine : T.gray }}>{valor > 0 ? "R$" + Math.round(valor).toLocaleString("pt-BR") : "—"}</div>
      <div style={{ width: "100%", height: 80, display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
        <div style={{ width: "60%", height: Math.max(pct, valor > 0 ? 4 : 0) + "%", background: destaque ? `linear-gradient(180deg,${T.amber},${T.wine})` : `linear-gradient(180deg,${T.wineL},${T.wineL.replace("F5","E0")})`, borderRadius: "6px 6px 0 0", transition: "height 0.6s ease", minHeight: valor > 0 ? 4 : 0 }} />
      </div>
      <div style={{ fontSize: 10, color: destaque ? T.wine : T.gray, fontWeight: destaque ? 700 : 400 }}>{label}</div>
    </div>
  );
}

// ── ABA CUPONS ────────────────────────────────────────────────
function Cupons({ cupons, onReload }) {
  const [novoForm, setNovoForm] = useState(false);
  const [novo, setNovo] = useState({ codigo: "", tipo: "percentual", valor: "", usoMax: "", validade: "", descricao: "" });
  const [saving, setSaving] = useState(false);
  const [testeCodigo, setTesteCodigo] = useState("");
  const [testeSubtotal, setTesteSubtotal] = useState("50");
  const [resultadoTeste, setResultadoTeste] = useState(null);

  async function criarCupom() {
    if (!novo.codigo || !novo.valor) return;
    setSaving(true);
    try {
      await authFetch(BACKEND_URL + "/cupons", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...novo, valor: parseFloat(novo.valor), usoMax: novo.usoMax ? parseInt(novo.usoMax) : null }) });
      onReload();
    } catch { onReload(); }
    setSaving(false);
    setNovoForm(false);
    setNovo({ codigo: "", tipo: "percentual", valor: "", usoMax: "", validade: "", descricao: "" });
  }

  async function toggleCupom(codigo, ativo) {
    try { await authFetch(BACKEND_URL + "/cupons/" + codigo + "/ativo", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ativo }) }); onReload(); } catch { onReload(); }
  }

  async function deletarCupom(codigo) {
    if (!window.confirm("Remover cupom " + codigo + "?")) return;
    try { await authFetch(BACKEND_URL + "/cupons/" + codigo, { method: "DELETE" }); onReload(); } catch { onReload(); }
  }

  async function testarCupom() {
    try {
      const res = await authFetch(BACKEND_URL + "/cupons/validar", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ codigo: testeCodigo, subtotal: parseFloat(testeSubtotal) }) });
      setResultadoTeste(await res.json());
    } catch { setResultadoTeste({ erro: "Erro ao testar" }); }
  }

  const inputStyle = { width: "100%", padding: "7px 10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 13, color: "#333", outline: "none", boxSizing: "border-box" };
  const tipoLabel = { percentual: "% Desconto", fixo: "R$ Fixo", frete: "Frete grátis" };

  return (
    <div style={{ padding: "16px 14px", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", gap: 10 }}>
        <Metrica icon="🎟️" label="Cupons ativos" valor={cupons.filter(c => c.ativo).length} cor="#7b1a0a" />
        <Metrica icon="📊" label="Total de usos" valor={cupons.reduce((s, c) => s + c.usoAtual, 0)} cor="#3b82f6" />
        <Metrica icon="💸" label="Cupons inativos" valor={cupons.filter(c => !c.ativo).length} cor="#aaa" />
      </div>

      <button onClick={() => setNovoForm(true)} style={{ background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 12, padding: "12px 0", fontWeight: 700, fontSize: 14, cursor: "pointer" }}>
        + Criar novo cupom
      </button>

      {novoForm && (
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 12px rgba(0,0,0,0.1)", border: "1.5px solid #7b1a0a" }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: "#333", marginBottom: 12 }}>🎟️ Novo cupom</div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Código *</div>
              <input value={novo.codigo} onChange={e => setNovo(p => ({ ...p, codigo: e.target.value.toUpperCase() }))} placeholder="Ex: NATAL20" style={inputStyle} />
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Tipo *</div>
              <select value={novo.tipo} onChange={e => setNovo(p => ({ ...p, tipo: e.target.value }))} style={inputStyle}>
                <option value="percentual">% Percentual</option>
                <option value="fixo">R$ Valor fixo</option>
                <option value="frete">Frete grátis</option>
              </select>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>{novo.tipo === "percentual" ? "Desconto (%)" : novo.tipo === "fixo" ? "Valor (R$)" : "Valor"} *</div>
              <input type="number" value={novo.valor} onChange={e => setNovo(p => ({ ...p, valor: e.target.value }))} placeholder={novo.tipo === "frete" ? "0" : "10"} disabled={novo.tipo === "frete"} style={{ ...inputStyle, background: novo.tipo === "frete" ? "#f5f5f5" : "#fff" }} />
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Uso máximo</div>
              <input type="number" value={novo.usoMax} onChange={e => setNovo(p => ({ ...p, usoMax: e.target.value }))} placeholder="Ilimitado" style={inputStyle} />
            </div>
          </div>
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Descrição</div>
            <input value={novo.descricao} onChange={e => setNovo(p => ({ ...p, descricao: e.target.value }))} placeholder="Ex: Desconto de fim de ano" style={inputStyle} />
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={criarCupom} disabled={saving} style={{ flex: 1, background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
              {saving ? "Criando..." : "✅ Criar cupom"}
            </button>
            <button onClick={() => setNovoForm(false)} style={{ background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "10px 16px", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>
              Cancelar
            </button>
          </div>
        </div>
      )}

      {/* Lista de cupons */}
      {cupons.map(c => (
        <div key={c.codigo} style={{ background: "#fff", borderRadius: 14, padding: "14px 16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", opacity: c.ativo ? 1 : 0.55 }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
            <div style={{ flex: 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontWeight: 800, fontSize: 15, color: "#7b1a0a", fontFamily: "monospace", letterSpacing: 1 }}>{c.codigo}</span>
                <span style={{ background: c.ativo ? "#d1fae5" : "#f0f0f0", color: c.ativo ? "#065f46" : "#888", borderRadius: 10, padding: "2px 8px", fontSize: 11, fontWeight: 700 }}>
                  {c.ativo ? "Ativo" : "Inativo"}
                </span>
                <span style={{ background: "#fef3c7", color: "#92400e", borderRadius: 10, padding: "2px 8px", fontSize: 11, fontWeight: 600 }}>
                  {tipoLabel[c.tipo]}
                </span>
              </div>
              <div style={{ fontSize: 13, color: "#333", marginTop: 4, fontWeight: 600 }}>
                {c.tipo === "percentual" ? c.valor + "% de desconto" : c.tipo === "fixo" ? "R$ " + c.valor + " de desconto" : "Frete grátis"}
              </div>
              {c.descricao && <div style={{ fontSize: 12, color: "#888", marginTop: 2 }}>{c.descricao}</div>}
              <div style={{ fontSize: 11, color: "#aaa", marginTop: 4 }}>
                Usado {c.usoAtual}x{c.usoMax ? " de " + c.usoMax : " (ilimitado)"}
                {c.usoMax && (
                  <span style={{ marginLeft: 8 }}>
                    <span style={{ display: "inline-block", width: 60, height: 4, background: "#f0f0f0", borderRadius: 2, verticalAlign: "middle" }}>
                      <span style={{ display: "block", width: Math.min((c.usoAtual / c.usoMax) * 100, 100) + "%", height: "100%", background: "#7b1a0a", borderRadius: 2 }} />
                    </span>
                  </span>
                )}
              </div>
            </div>
            <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
              <button onClick={() => toggleCupom(c.codigo, !c.ativo)} title={c.ativo ? "Desativar" : "Ativar"} style={{ background: c.ativo ? "#fee2e2" : "#d1fae5", border: "none", borderRadius: 8, padding: "6px 8px", cursor: "pointer", fontSize: 14 }}>
                {c.ativo ? "❌" : "✅"}
              </button>
              <button onClick={() => deletarCupom(c.codigo)} title="Remover" style={{ background: "#fee2e2", border: "none", borderRadius: 8, padding: "6px 8px", cursor: "pointer", fontSize: 14 }}>
                🗑️
              </button>
            </div>
          </div>
        </div>
      ))}

      {/* Testar cupom */}
      <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 12 }}>🧪 Simular cupom</div>
        <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
          <div style={{ flex: 2 }}>
            <div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Código</div>
            <input value={testeCodigo} onChange={e => { setTesteCodigo(e.target.value.toUpperCase()); setResultadoTeste(null); }} placeholder="BEMVINDO10" style={inputStyle} />
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Subtotal (R$)</div>
            <input type="number" value={testeSubtotal} onChange={e => setTesteSubtotal(e.target.value)} style={inputStyle} />
          </div>
        </div>
        <button onClick={testarCupom} disabled={!testeCodigo} style={{ width: "100%", background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
          Simular desconto
        </button>
        {resultadoTeste && (
          <div style={{ marginTop: 10, padding: "10px 12px", borderRadius: 10, background: resultadoTeste.erro ? "#fee2e2" : "#d1fae5", border: "1px solid " + (resultadoTeste.erro ? "#ef4444" : "#10b981") }}>
            {resultadoTeste.erro
              ? <div style={{ fontWeight: 700, fontSize: 13, color: "#991b1b" }}>❌ {resultadoTeste.erro}</div>
              : <>
                <div style={{ fontWeight: 700, fontSize: 13, color: "#065f46" }}>✅ Cupom válido!</div>
                <div style={{ fontSize: 12, color: "#555", marginTop: 4 }}>
                  Desconto: <strong>{fmtBR(resultadoTeste.desconto)}</strong>
                  {" · "}Total final: <strong>{fmtBR((parseFloat(testeSubtotal) + 5 - (resultadoTeste.desconto || 0)))}</strong>
                </div>
              </>
            }
          </div>
        )}
      </div>
    </div>
  );
}

// ── ABA FIDELIDADE ────────────────────────────────────────────
function Fidelidade({ pedidos, config }) {
  const meta = config?.fidelidade?.pedidosParaGanhar || 5;
  const brinde = config?.fidelidade?.brinde || "1 espetinho grátis";

  // Calcula fidelidade a partir dos pedidos entregues
  const fm = {};
  pedidos.filter(p => p.status === "entregue").forEach(p => {
    if (!fm[p.telefone]) fm[p.telefone] = { nome: p.cliente, telefone: p.telefone, total: 0 };
    fm[p.telefone].total += 1;
  });
  const clientes = Object.values(fm).sort((a, b) => b.total - a.total);

  return (
    <div style={{ padding: "16px 14px", display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Regra atual */}
      <div style={{ background: "linear-gradient(135deg,#7b1a0a,#c0392b)", borderRadius: 14, padding: "16px", color: "#fff" }}>
        <div style={{ fontSize: 22, marginBottom: 6 }}>🏆</div>
        <div style={{ fontWeight: 800, fontSize: 16 }}>Programa de Fidelidade</div>
        <div style={{ fontSize: 13, opacity: 0.9, marginTop: 4 }}>
          A cada <strong>{meta} pedidos</strong> entregues, o cliente ganha:
        </div>
        <div style={{ fontSize: 15, fontWeight: 700, marginTop: 6, background: "rgba(255,255,255,0.2)", borderRadius: 10, padding: "6px 12px", display: "inline-block" }}>
          🎁 {brinde}
        </div>
      </div>

      {/* Métricas */}
      <div style={{ display: "flex", gap: 10 }}>
        <Metrica icon="👥" label="Clientes no programa" valor={clientes.length} cor="#7b1a0a" />
        <Metrica icon="🎁" label="Brindes gerados" valor={clientes.reduce((s, c) => s + Math.floor(c.total / meta), 0)} cor="#10b981" />
        <Metrica icon="🔥" label="Perto do brinde" valor={clientes.filter(c => (c.total % meta) >= meta - 1).length} sub={"falta 1 pedido"} cor="#f59e0b" />
      </div>

      {/* Ranking de clientes */}
      <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 12 }}>📊 Progresso dos clientes</div>
        {clientes.length === 0
          ? <div style={{ textAlign: "center", padding: "20px 0", color: "#ccc", fontSize: 14 }}>Nenhum pedido entregue ainda</div>
          : clientes.map(c => {
            const progresso = c.total % meta;
            const brindesGanhos = Math.floor(c.total / meta);
            const pct = (progresso / meta) * 100;
            return (
              <div key={c.telefone} style={{ marginBottom: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 5 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <div style={{ width: 34, height: 34, borderRadius: "50%", background: corAvatar(c.nome), display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 13, flexShrink: 0 }}>
                      {iniciais(c.nome)}
                    </div>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 13, color: "#1a1a1a" }}>{c.nome}</div>
                      <div style={{ fontSize: 11, color: "#aaa" }}>{c.total} pedido{c.total !== 1 ? "s" : ""} entregue{c.total !== 1 ? "s" : ""}{brindesGanhos > 0 ? " · 🎁 " + brindesGanhos + " brinde" + (brindesGanhos > 1 ? "s" : "") + " ganho" + (brindesGanhos > 1 ? "s" : "") : ""}</div>
                    </div>
                  </div>
                  <div style={{ textAlign: "right", fontSize: 12 }}>
                    {progresso === 0 && c.total > 0
                      ? <span style={{ color: "#10b981", fontWeight: 700 }}>🎁 Ganhou!</span>
                      : <span style={{ color: "#888" }}>{progresso}/{meta}</span>
                    }
                  </div>
                </div>
                <div style={{ height: 6, background: "#f0f0f0", borderRadius: 3 }}>
                  <div style={{ height: "100%", width: pct + "%", background: pct >= 80 ? "linear-gradient(90deg,#f59e0b,#d97706)" : "linear-gradient(90deg,#c0392b,#7b1a0a)", borderRadius: 3, transition: "width 0.6s" }} />
                </div>
                {pct >= 80 && pct < 100 && (
                  <div style={{ fontSize: 10, color: "#d97706", fontWeight: 600, marginTop: 3 }}>
                    🔥 Falta {meta - progresso} pedido{meta - progresso !== 1 ? "s" : ""} para o brinde!
                  </div>
                )}
              </div>
            );
          })
        }
      </div>
    </div>
  );
}

// ── ABA AVALIAÇÕES ────────────────────────────────────────────
function Avaliacoes({ avaliacoes }) {
  const media = avaliacoes.length > 0 ? avaliacoes.reduce((s, a) => s + a.nota, 0) / avaliacoes.length : 0;
  const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  avaliacoes.forEach(a => dist[a.nota]++);
  const max = Math.max(...Object.values(dist), 1);

  return (
    <div style={{ padding: "16px 14px", display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Nota geral */}
      <div style={{ background: "#fff", borderRadius: 14, padding: "20px 16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", alignItems: "center", gap: 20 }}>
        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 48, fontWeight: 900, color: "#7b1a0a", lineHeight: 1 }}>{media.toFixed(1)}</div>
          <div style={{ fontSize: 20, marginTop: 4 }}>{"⭐".repeat(Math.round(media))}</div>
          <div style={{ fontSize: 12, color: "#aaa", marginTop: 4 }}>{avaliacoes.length} avaliação{avaliacoes.length !== 1 ? "ões" : ""}</div>
        </div>
        <div style={{ flex: 1 }}>
          {[5, 4, 3, 2, 1].map(n => (
            <div key={n} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 5 }}>
              <div style={{ fontSize: 12, color: "#888", width: 16, textAlign: "right" }}>{n}</div>
              <span style={{ fontSize: 12 }}>⭐</span>
              <div style={{ flex: 1, height: 8, background: "#f0f0f0", borderRadius: 4 }}>
                <div style={{ height: "100%", width: ((dist[n] || 0) / max * 100) + "%", background: n >= 4 ? "linear-gradient(90deg,#10b981,#059669)" : n === 3 ? "#f59e0b" : "#ef4444", borderRadius: 4, transition: "width 0.6s" }} />
              </div>
              <div style={{ fontSize: 11, color: "#aaa", width: 20 }}>{dist[n] || 0}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Métricas */}
      <div style={{ display: "flex", gap: 10 }}>
        <Metrica icon="😍" label="Nota 5" valor={dist[5] || 0} sub={avaliacoes.length > 0 ? Math.round((dist[5] || 0) / avaliacoes.length * 100) + "%" : "0%"} cor="#10b981" />
        <Metrica icon="😐" label="Nota 3" valor={dist[3] || 0} cor="#f59e0b" />
        <Metrica icon="😞" label="Notas 1-2" valor={(dist[1] || 0) + (dist[2] || 0)} cor="#ef4444" />
      </div>

      {/* Lista de avaliações */}
      <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 12 }}>📝 Últimas avaliações</div>
        {avaliacoes.length === 0
          ? <div style={{ textAlign: "center", padding: "20px 0", color: "#ccc", fontSize: 14 }}>Nenhuma avaliação ainda</div>
          : [...avaliacoes].sort((a, b) => new Date(b.horario) - new Date(a.horario)).map((a, i) => (
            <div key={i} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 0", borderBottom: "1px dashed #f0f0f0" }}>
              <div style={{ width: 36, height: 36, borderRadius: "50%", background: corAvatar(a.cliente), display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 13, flexShrink: 0 }}>
                {iniciais(a.cliente)}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 700, fontSize: 13, color: "#1a1a1a" }}>{a.cliente}</div>
                <div style={{ fontSize: 11, color: "#aaa" }}>Pedido #{a.pedidoId} · {dtFmt(a.horario)}</div>
                {a.comentario && <div style={{ fontSize: 12, color: "#555", marginTop: 3, fontStyle: "italic" }}>"{a.comentario}"</div>}
              </div>
              <div style={{ fontSize: 18, flexShrink: 0 }}>
                {["😞","😕","😐","😊","😍"][a.nota - 1]}
              </div>
              <div style={{ fontWeight: 800, fontSize: 14, color: a.nota >= 4 ? "#10b981" : a.nota === 3 ? "#f59e0b" : "#ef4444", flexShrink: 0 }}>
                {a.nota}/5
              </div>
            </div>
          ))
        }
      </div>
    </div>
  );
}

// ── ABA CARDÁPIO ──────────────────────────────────────────────
function Cardapio({ cardapio, onReload }) {
  const [filtro, setFiltro] = useState("todos");
  const [busca, setBusca] = useState("");
  const [editando, setEditando] = useState(null);
  const [adicionando, setAdicionando] = useState(false);
  const [saving, setSaving] = useState(false);
  const [novoItem, setNovoItem] = useState({ categoria: "", nome: "", preco: "", tempoPreparo: 10, obs: "" });

  const categorias = ordenarCategorias(cardapio.map(i => i.categoria));
  const itens = ordenarCardapio(
    cardapio.filter(i => filtro === "todos" || i.categoria === filtro).filter(i => i.nome.toLowerCase().includes(busca.toLowerCase())),
    categorias
  );
  const inputStyle = { width: "100%", padding: "7px 10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 13, color: "#333", outline: "none", boxSizing: "border-box" };

  async function toggleAtivo(item) {
    try { await authFetch(BACKEND_URL + "/cardapio/" + item.id + "/ativo", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ativo: !item.ativo }) }); onReload(); } catch { onReload(); }
  }
  async function salvarEdicao(item) {
    // Campo de preço apagado virava NaN e o item saía "R$ NaN" no cardápio
    if (!String(item.nome || "").trim()) return alert("O nome do item não pode ficar em branco.");
    // Os preços vêm da máscara ("R$ 4,50"). Antes o campo numérico lia a cada
    // tecla e a vírgula sumia: "4,50" virava 4 (queixa do suco de laranja, 21/10).
    if (String(item.preco ?? "").trim() === "") return alert("Informe o preço.");
    const preco = parseMoedaGlobal(item.preco);
    if (!Number.isFinite(preco) || preco < 0) return alert("Informe um preço válido.");
    setSaving(true);
    // Variação em branco é rascunho do formulário, não erro: some no salvamento
    const limpo = {
      ...item, preco,
      tempoPreparo: Number.isFinite(Number(item.tempoPreparo)) ? Number(item.tempoPreparo) : 10,
      variacoes: (item.variacoes || []).filter(v => String(v.nome || "").trim() !== "").map(v => ({ ...v, preco: parseMoedaGlobal(v.preco) })),
    };
    try {
      const r = await authFetch(BACKEND_URL + "/cardapio/" + item.id, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(limpo),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        // Sem isso o erro do servidor sumia e o usuário achava que tinha salvo
        alert("Nao foi possivel salvar: " + (d.erro || ("erro " + r.status)));
        setSaving(false);
        return;
      }
      onReload();
    } catch { onReload(); }
    setSaving(false); setEditando(null);
  }
  async function deletarItem(id) {
    if (!window.confirm("Remover item?")) return;
    try { await authFetch(BACKEND_URL + "/cardapio/" + id, { method: "DELETE" }); onReload(); } catch { onReload(); }
  }
  async function adicionarItem() {
    if (!novoItem.categoria.trim() || !novoItem.nome.trim() || !novoItem.preco) return alert("Preencha categoria, nome e preço.");
    setSaving(true);
    try {
      const r = await authFetch(BACKEND_URL + "/cardapio", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...novoItem, preco: parseMoedaGlobal(novoItem.preco), tempoPreparo: parseInt(novoItem.tempoPreparo) }) });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        alert("Nao foi possivel adicionar: " + (d.erro || ("erro " + r.status)));
        setSaving(false);
        return;   // mantém o formulário preenchido para corrigir
      }
      onReload();
    } catch { onReload(); }
    setSaving(false); setAdicionando(false); setNovoItem({ categoria: "", nome: "", preco: "", tempoPreparo: 10, obs: "" });
  }

  return (
    <div style={{ padding: "16px 14px", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", gap: 10 }}>
        <Metrica icon="🍢" label="Total" valor={cardapio.length} cor="#7b1a0a" />
        <Metrica icon="✅" label="Ativos" valor={cardapio.filter(i => i.ativo).length} cor="#10b981" />
        <Metrica icon="❌" label="Em falta" valor={cardapio.filter(i => !i.ativo).length} cor="#ef4444" />
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <div style={{ flex: 1, background: "#fff", borderRadius: 12, padding: "9px 14px", boxShadow: "0 2px 8px rgba(0,0,0,0.07)", display: "flex", alignItems: "center", gap: 8 }}>
          <span>🔍</span>
          <input value={busca} onChange={e => setBusca(e.target.value)} placeholder="Buscar item..." style={{ border: "none", outline: "none", flex: 1, fontSize: 13, background: "transparent" }} />
        </div>
        <button onClick={() => setAdicionando(true)} style={{ background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 12, padding: "0 16px", fontWeight: 700, fontSize: 13, cursor: "pointer", whiteSpace: "nowrap" }}>+ Novo</button>
      </div>
      {adicionando && (
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 12px rgba(0,0,0,0.1)", border: "1.5px solid #7b1a0a" }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: "#333", marginBottom: 12 }}>➕ Novo item</div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <div style={{ flex: 1 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Categoria *</div><input value={novoItem.categoria} onChange={e => setNovoItem(p => ({ ...p, categoria: e.target.value }))} placeholder="Ex: Tradicionais" style={inputStyle} /></div>
            <div style={{ flex: 1 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Nome *</div><input value={novoItem.nome} onChange={e => setNovoItem(p => ({ ...p, nome: e.target.value }))} placeholder="Ex: Cordeiro" style={inputStyle} /></div>
          </div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <div style={{ flex: 1 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Preço (R$) *</div><InputDinheiro value={novoItem.preco} onChange={v => setNovoItem(p => ({ ...p, preco: v }))} style={inputStyle} /></div>
            <div style={{ flex: 1 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>⏱️ Preparo (min)</div><input type="number" value={novoItem.tempoPreparo} onChange={e => setNovoItem(p => ({ ...p, tempoPreparo: e.target.value }))} style={inputStyle} /></div>
            <div style={{ flex: 1 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Obs.</div><input value={novoItem.obs} onChange={e => setNovoItem(p => ({ ...p, obs: e.target.value }))} style={inputStyle} /></div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={adicionarItem} disabled={saving} style={{ flex: 1, background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>{saving ? "Salvando..." : "✅ Adicionar"}</button>
            <button onClick={() => setAdicionando(false)} style={{ background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "10px 16px", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
          </div>
        </div>
      )}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", paddingBottom: 2 }}>
        {categorias.map(cat => (
          <button key={cat} onClick={() => setFiltro(cat)} style={{ whiteSpace: "nowrap", padding: "5px 12px", borderRadius: 20, border: "none", cursor: "pointer", fontSize: 12, fontWeight: filtro === cat ? 700 : 500, background: filtro === cat ? "#7b1a0a" : "#f0f0f0", color: filtro === cat ? "#fff" : "#555" }}>{cat === "todos" ? "📋 Todos" : cat}</button>
        ))}
      </div>
      {/* Grade de cartoes: no PC a linha ocupava 960px, com o nome numa ponta e
          o preco na outra. Em edicao o cartao toma a linha inteira. */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 10, alignItems: "start" }}>
      {itens.map(item => (
        <div key={item.id} style={{ background: "#fff", borderRadius: 14, padding: "12px 14px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", opacity: item.ativo ? 1 : 0.55, gridColumn: editando?.id === item.id ? "1/-1" : "auto" }}>
          {editando?.id === item.id ? (
            <div>
              <div style={{ fontSize: 12, fontWeight: 700, color: "#7b1a0a", marginBottom: 10 }}>✏️ Editando: {item.nome}</div>
              <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                <div style={{ flex: 2 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Nome</div><input value={editando.nome} onChange={e => setEditando(p => ({ ...p, nome: e.target.value }))} style={inputStyle} /></div>
                <div style={{ flex: 1 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Categoria</div><input value={editando.categoria} onChange={e => setEditando(p => ({ ...p, categoria: e.target.value }))} style={inputStyle} /></div>
              </div>
              <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                <div style={{ flex: 1 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Preço (R$)</div><InputDinheiro value={editando.preco} onChange={v => setEditando(p => ({ ...p, preco: v }))} style={inputStyle} /></div>
                <div style={{ flex: 1 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>⏱️ Preparo (min)</div><input type="number" value={editando.tempoPreparo} onChange={e => setEditando(p => ({ ...p, tempoPreparo: parseInt(e.target.value) }))} style={inputStyle} /></div>
                <div style={{ flex: 1 }}><div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Obs.</div><input value={editando.obs || ""} onChange={e => setEditando(p => ({ ...p, obs: e.target.value }))} style={inputStyle} /></div>
              </div>

              {/* Variações — mesmo prato, preço diferente conforme a escolha */}
              <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 10, marginBottom: 8 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#666", marginBottom: 2 }}>🍖 Variações (opcional)</div>
                <div style={{ fontSize: 10, color: "#aaa", marginBottom: 6, lineHeight: 1.5 }}>
                  Para prato que muda de preço conforme a escolha — o tipo de carne, por exemplo.
                  Cada variação leva o <strong>preço final</strong> do item, não o acréscimo.
                  Sem nenhuma variação, o item usa o preço lá em cima.
                </div>

                {(editando.variacoes || []).length > 0 && (
                  <div style={{ marginBottom: 6 }}>
                    <div style={{ fontSize: 10, color: "#888", marginBottom: 2 }}>Título da escolha</div>
                    <input value={editando.variacaoRotulo || ""} placeholder="Tipo de carne"
                      onChange={e => setEditando(p => ({ ...p, variacaoRotulo: e.target.value }))}
                      style={{ ...inputStyle, fontSize: 12 }} />
                  </div>
                )}

                {(editando.variacoes || []).map((v, idx) => (
                  <div key={idx} style={{ display: "flex", gap: 6, marginBottom: 5, alignItems: "center" }}>
                    <input value={v.nome} placeholder="Picanha"
                      onChange={e => setEditando(p => ({ ...p, variacoes: (p.variacoes || []).map((x, i) => i === idx ? { ...x, nome: e.target.value } : x) }))}
                      style={{ ...inputStyle, fontSize: 12, flex: 2 }} />
                    <InputDinheiro value={v.preco}
                      onChange={t => setEditando(p => ({ ...p, variacoes: (p.variacoes || []).map((x, i) => i === idx ? { ...x, preco: t } : x) }))}
                      style={{ ...inputStyle, fontSize: 12, flex: 1 }} />
                    <button onClick={() => setEditando(p => ({ ...p, variacoes: (p.variacoes || []).filter((_, i) => i !== idx) }))}
                      style={{ background: "#fee2e2", color: "#ef4444", border: "none", borderRadius: 8, padding: "8px 10px", fontSize: 12, cursor: "pointer", fontWeight: 700 }}>✕</button>
                  </div>
                ))}

                <button onClick={() => setEditando(p => ({ ...p, variacoes: [...(p.variacoes || []), { nome: "", preco: p.preco || "" }] }))}
                  style={{ background: "#f0f0f0", color: "#555", border: "none", borderRadius: 8, padding: "8px 12px", fontSize: 12, cursor: "pointer", fontWeight: 700 }}>
                  + Variação
                </button>
              </div>

              {/* Dados fiscais — quem define e o contador. Vazio = usa o padrao da config fiscal */}
              <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 10, marginBottom: 8 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#666", marginBottom: 2 }}>🧾 Dados fiscais (NFC-e)</div>
                <div style={{ fontSize: 10, color: "#aaa", marginBottom: 6 }}>Deixe vazio para usar o padrao definido em Config → Fiscal. Peca os valores ao contador.</div>
                <div style={{ display: "flex", gap: 6 }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 10, color: "#888", marginBottom: 2 }}>NCM</div>
                    <input value={editando.fiscal?.ncm || ""} onChange={e => setEditando(p => ({ ...p, fiscal: { ...(p.fiscal||{}), ncm: e.target.value } }))} placeholder="padrao" style={{ ...inputStyle, fontSize: 12 }} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 10, color: "#888", marginBottom: 2 }}>CFOP</div>
                    <input value={editando.fiscal?.cfop || ""} onChange={e => setEditando(p => ({ ...p, fiscal: { ...(p.fiscal||{}), cfop: e.target.value } }))} placeholder="padrao" style={{ ...inputStyle, fontSize: 12 }} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 10, color: "#888", marginBottom: 2 }}>CSOSN</div>
                    <input value={editando.fiscal?.csosn || ""} onChange={e => setEditando(p => ({ ...p, fiscal: { ...(p.fiscal||{}), csosn: e.target.value } }))} placeholder="padrao" style={{ ...inputStyle, fontSize: 12 }} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 10, color: "#888", marginBottom: 2 }}>CEST</div>
                    <input value={editando.fiscal?.cest || ""} onChange={e => setEditando(p => ({ ...p, fiscal: { ...(p.fiscal||{}), cest: e.target.value } }))} placeholder="se ST" style={{ ...inputStyle, fontSize: 12 }} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 10, color: "#888", marginBottom: 2 }}>Unid.</div>
                    <input value={editando.fiscal?.unidade || ""} onChange={e => setEditando(p => ({ ...p, fiscal: { ...(p.fiscal||{}), unidade: e.target.value } }))} placeholder="UN" style={{ ...inputStyle, fontSize: 12 }} />
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => salvarEdicao(editando)} disabled={saving} style={{ flex: 1, background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "9px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>{saving ? "Salvando..." : "💾 Salvar"}</button>
                <button onClick={() => setEditando(null)} style={{ background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "9px 14px", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span style={{ fontWeight: 700, fontSize: 14, color: "#1a1a1a", lineHeight: 1.25 }}>{item.nome}</span>
                {!item.ativo && <span style={{ background: "#fee2e2", color: "#ef4444", borderRadius: 10, padding: "1px 8px", fontSize: 11, fontWeight: 700 }}>Em falta</span>}
              </div>
              <div style={{ fontSize: 12, color: "#888" }}>{item.categoria}{item.obs && " · " + item.obs}{" · ⏱️ " + item.tempoPreparo + "min"}</div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 2 }}>
                <div>
                  <div style={{ fontWeight: 800, fontSize: 15, color: "#7b1a0a" }}>{fmtBR(item.preco)}</div>
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  <button onClick={() => toggleAtivo(item)} title={item.ativo ? "Marcar em falta" : "Voltar a vender"} style={{ background: item.ativo ? "#d1fae5" : "#fee2e2", border: "none", borderRadius: 8, padding: "6px 8px", cursor: "pointer", fontSize: 14 }}>{item.ativo ? "✅" : "❌"}</button>
                  <button onClick={() => setEditando({ ...item, preco: moedaDeNumero(item.preco), variacoes: (item.variacoes || []).map(v => ({ ...v, preco: moedaDeNumero(v.preco) })) })} title="Editar" style={{ background: "#dbeafe", border: "none", borderRadius: 8, padding: "6px 8px", cursor: "pointer", fontSize: 14 }}>✏️</button>
                  <button onClick={() => deletarItem(item.id)} title="Excluir" style={{ background: "#fee2e2", border: "none", borderRadius: 8, padding: "6px 8px", cursor: "pointer", fontSize: 14 }}>🗑️</button>
                </div>
              </div>
            </div>
          )}
        </div>
      ))}
      </div>
    </div>
  );
}

// ── CORRIGIR VENDA JÁ FECHADA ─────────────────────────────────
// Erra-se a forma de pagamento, esquece-se o desconto, digita-se a gorjeta
// errada. Antes a única saída era EXCLUIR a venda — o que apagava o registro
// inteiro e ninguém sabia depois o que tinha acontecido.
// Itens ficam de fora: mexer neles exige refazer a baixa de estoque.
function CorrigirVenda({ venda, onPronto, onCancelar }) {
  const subtotal = Number(venda.subtotal) > 0 ? Number(venda.subtotal) : Number(venda.total) || 0;
  const [mesa, setMesa] = useState(String(venda.mesa ?? ""));
  const [cliente, setCliente] = useState(venda.cliente === "—" ? "" : (venda.cliente || ""));
  const [desconto, setDesconto] = useState(Number(venda.desconto) > 0 ? mascaraMoeda(String(Math.round(Number(venda.desconto) * 100))) : "");
  const [gorjeta, setGorjeta] = useState(Number(venda.gorjeta) > 0 ? mascaraMoeda(String(Math.round(Number(venda.gorjeta) * 100))) : "");
  // Troco em dinheiro de quem passou a mais no cartão/Pix (esqueceram de marcar, ou marcaram errado)
  const [devolvidoTxt, setDevolvidoTxt] = useState(Number(venda.dinheiroDevolvido) > 0 ? mascaraMoeda(String(Math.round(Number(venda.dinheiroDevolvido) * 100))) : "");
  const recursosServidor = useRecursosServidor();
  const podeDevolvido = recursosServidor.includes("dinheiroDevolvido") || Number(venda.dinheiroDevolvido) > 0;
  const jaEraMisto = (venda.pagamentos || []).length > 1;
  const [dividido, setDividido] = useState(jaEraMisto);
  const [formaUnica, setFormaUnica] = useState(jaEraMisto ? "pix"
    : venda.pagamento === "cartao" ? chaveFormaPag(venda.pagamentos?.[0] || { tipo: "cartao" })
      : (venda.pagamento || "dinheiro"));
  const [valores, setValores] = useState(() => {
    const v = { pix: "", credito: "", debito: "", dinheiro: "" };
    for (const p of venda.pagamentos || []) {
      const k = chaveFormaPag(p);
      if (v[k] !== undefined) v[k] = mascaraMoeda(String(Math.round(Number(p.valor) * 100)));
    }
    return v;
  });
  const [motivo, setMotivo] = useState("");
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState(null);

  const vDesc = parseMoedaGlobal(desconto);
  const vGorj = parseMoedaGlobal(gorjeta);
  // A cortesia não muda na correção (os itens também não)
  const cortesia = Number(venda.cortesia) || 0;
  const total = parseFloat((subtotal - cortesia - vDesc).toFixed(2));
  const vDev = podeDevolvido ? parseMoedaGlobal(devolvidoTxt) : 0;
  const aPagar = parseFloat((total + vGorj + vDev).toFixed(2));

  const listaPag = dividido
    ? FORMAS_PAG.map(([tipo]) => ({ tipo, valor: parseMoedaGlobal(valores[tipo]) })).filter(p => p.valor > 0)
    : [{ tipo: formaUnica, valor: aPagar }];
  const somaPag = listaPag.reduce((s, p) => s + p.valor, 0);
  const pagFecha = Math.abs(somaPag - aPagar) <= 0.02 && listaPag.length > 0;
  const podeSalvar = total > 0 && vDesc <= subtotal && vGorj <= total && pagFecha && !salvando;

  async function salvar() {
    setSalvando(true); setErro(null);
    try {
      const r = await authFetch(BACKEND_URL + "/vendas-salao/" + venda._id, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mesa: parseInt(mesa) || 0,
          cliente: cliente.trim() || "—",
          desconto: vDesc, descontoTipo: vDesc > 0 ? "valor" : "", descontoInfo: vDesc > 0 ? "corrigido no caixa" : "",
          gorjeta: vGorj, gorjetaTipo: vGorj > 0 ? "valor" : "", gorjetaInfo: vGorj > 0 ? "corrigido no caixa" : "",
          ...(podeDevolvido ? { dinheiroDevolvido: vDev } : {}),
          total,
          pagamentos: listaPag.map(normalizarFormaPag),
          motivo: motivo.trim(),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setErro(d.erro || `Erro ${r.status}`); setSalvando(false); return; }
      onPronto(d.venda);
    } catch { setErro("Erro de conexao."); }
    setSalvando(false);
  }

  const inp = { width: "100%", padding: "9px 11px", border: "1.5px solid #e0e0e0", borderRadius: 9, fontSize: 14, color: "#333", outline: "none", boxSizing: "border-box" };
  const rot = { fontSize: 11, color: "#888", marginBottom: 3 };

  return (
    <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px dashed #f0f0f0", display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: "#333" }}>✏️ Corrigir venda</div>

      <div style={{ display: "flex", gap: 8 }}>
        <div style={{ width: 80 }}><div style={rot}>Mesa</div>
          <input inputMode="numeric" value={mesa} onChange={e => setMesa(e.target.value.replace(/\D/g, ""))} style={inp} /></div>
        <div style={{ flex: 1 }}><div style={rot}>Cliente</div>
          <input value={cliente} onChange={e => setCliente(e.target.value)} placeholder="—" style={inp} /></div>
      </div>

      <div style={{ display: "flex", gap: 8 }}>
        <div style={{ flex: 1 }}><div style={rot}>Desconto</div>
          <input inputMode="decimal" value={desconto} onChange={e => setDesconto(mascaraMoeda(e.target.value))} placeholder="0,00" style={inp} /></div>
        <div style={{ flex: 1 }}><div style={rot}>Gorjeta</div>
          <input inputMode="decimal" value={gorjeta} onChange={e => setGorjeta(mascaraMoeda(e.target.value))} placeholder="0,00" style={inp} /></div>
      </div>
      {podeDevolvido && (
        <div><div style={rot}>💵 Troco em dinheiro (cliente passou a mais no cartão/Pix)</div>
          <input inputMode="decimal" value={devolvidoTxt} onChange={e => setDevolvidoTxt(mascaraMoeda(e.target.value))} placeholder="0,00" style={inp} /></div>
      )}

      <div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
          <div style={rot}>Pagamento</div>
          <button onClick={() => setDividido(d => !d)}
            style={{ background: dividido ? "#7b1a0a" : "#f0f0f0", color: dividido ? "#fff" : "#666", border: "none", borderRadius: 8, padding: "4px 9px", fontSize: 11, fontWeight: 700, cursor: "pointer" }}>
            {dividido ? "↩ Uma forma" : "✂️ Dividir"}
          </button>
        </div>
        {!dividido ? (
          <div style={{ display: "flex", gap: 6 }}>
            {FORMAS_PAG.map(([k, l]) => (
              <button key={k} onClick={() => setFormaUnica(k)}
                style={{ flex: 1, padding: "9px 2px", borderRadius: 10, border: `2px solid ${formaUnica === k ? "#7b1a0a" : "#e0e0e0"}`, background: formaUnica === k ? "#fef0ed" : "#fff", fontWeight: formaUnica === k ? 700 : 500, fontSize: 12, cursor: "pointer", color: formaUnica === k ? "#7b1a0a" : "#555" }}>{l}</button>
            ))}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {FORMAS_PAG.map(([k, l]) => (
              <div key={k} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <div style={{ width: 92, fontSize: 12, fontWeight: 600, color: "#555", flexShrink: 0 }}>{l}</div>
                <input inputMode="decimal" value={valores[k]} placeholder="0,00"
                  onChange={e => setValores(v => ({ ...v, [k]: mascaraMoeda(e.target.value) }))} style={{ ...inp, flex: 1, minWidth: 0 }} />
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Conferência */}
      <div style={{ background: "#faf9f8", borderRadius: 10, padding: "9px 12px", fontSize: 12.5, lineHeight: 1.8 }}>
        <div style={{ display: "flex", justifyContent: "space-between", color: "#666" }}><span>Itens (não muda)</span><span>{fmtR(subtotal)}</span></div>
        {cortesia > 0 && <div style={{ display: "flex", justifyContent: "space-between", color: "#a21caf" }}><span>🎁 Cortesia (não muda)</span><span>− {fmtR(cortesia)}</span></div>}
        {vDesc > 0 && <div style={{ display: "flex", justifyContent: "space-between", color: "#10b981" }}><span>Desconto</span><span>− {fmtR(vDesc)}</span></div>}
        <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, color: "#7b1a0a" }}><span>Total da venda</span><span>{fmtR(total)}</span></div>
        {(vGorj > 0 || vDev > 0) && <>
          {vGorj > 0 && <div style={{ display: "flex", justifyContent: "space-between", color: "#065f46" }}><span>Gorjeta</span><span>+ {fmtR(vGorj)}</span></div>}
          {vDev > 0 && <div style={{ display: "flex", justifyContent: "space-between", color: "#1d4ed8" }}><span>💵 Troco em dinheiro</span><span>+ {fmtR(vDev)}</span></div>}
          <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}><span>{vDev > 0 ? "Passado no cartão/Pix e dinheiro" : "Recebido"}</span><span>{fmtR(aPagar)}</span></div>
        </>}
        <div style={{ marginTop: 4, fontWeight: 700, color: pagFecha ? "#065f46" : "#92400e" }}>
          {pagFecha ? "✅ Pagamento fecha" : `⚠️ Pagamento soma ${fmtR(somaPag)}, precisa ser ${fmtR(aPagar)}`}
        </div>
      </div>

      <div>
        <div style={rot}>Motivo da correção (fica registrado)</div>
        <input value={motivo} onChange={e => setMotivo(e.target.value)} placeholder="Ex: cliente pagou no pix, não em dinheiro" style={inp} />
      </div>

      {erro && <div style={{ background: "#fee2e2", color: "#991b1b", borderRadius: 9, padding: "9px 12px", fontSize: 12, fontWeight: 600 }}>{erro}</div>}

      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={salvar} disabled={!podeSalvar}
          style={{ flex: 2, background: podeSalvar ? "linear-gradient(135deg,#065f46,#10b981)" : "#ccc", color: "#fff", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: podeSalvar ? "pointer" : "not-allowed" }}>
          {salvando ? "Salvando..." : "💾 Salvar correção"}
        </button>
        <button onClick={onCancelar} style={{ flex: 1, background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
      </div>
    </div>
  );
}

// ── NFC-e NA LISTA DE VENDAS ──────────────────────────────────
function BadgeNota({ status }) {
  if (!status || status === "sem_nota") return null;
  const cfg = {
    autorizada:  { txt: "🧾 Com nota", bg: "#d1fae5", cor: "#065f46" },
    processando: { txt: "⏳ Emitindo",  bg: "#fef3c7", cor: "#92400e" },
    rejeitada:   { txt: "❌ Rejeitada", bg: "#fee2e2", cor: "#991b1b" },
    erro:        { txt: "⚠️ Erro",      bg: "#fee2e2", cor: "#991b1b" },
    cancelada:   { txt: "🚫 Cancelada", bg: "#f0f0f0", cor: "#666" },
  }[status];
  if (!cfg) return null;
  return (
    <div style={{ display: "inline-block", background: cfg.bg, color: cfg.cor, borderRadius: 8, padding: "2px 8px", fontSize: 10, fontWeight: 700, marginTop: 3 }}>
      {cfg.txt}
    </div>
  );
}

function BotaoEmitirNota({ venda, onEmitido }) {
  const [emitindo, setEmitindo] = useState(false);
  const [erro, setErro] = useState(null);
  const [aviso, setAviso] = useState(null);
  const [cpf, setCpf] = useState("");
  const [pedindoCpf, setPedindoCpf] = useState(false);
  const [nota, setNota] = useState(null);           // a ultima nota desta venda
  const [cancelando, setCancelando] = useState(false);
  const [motivo, setMotivo] = useState("");

  const status = venda.notaFiscalStatus || "sem_nota";

  // Carrega a nota para mostrar numero, DANFE ou o motivo da rejeicao
  async function carregarNota(id) {
    if (!id) { setNota(null); return; }
    try {
      const r = await authFetch(BACKEND_URL + "/notas/" + id);
      if (r.ok) setNota(await r.json());
    } catch {}
  }
  useEffect(() => { carregarNota(venda.notaFiscalId); }, [venda.notaFiscalId, status]);

  function avisarPai(novoStatus, notaId) { if (onEmitido) onEmitido(novoStatus, notaId); }

  async function emitir() {
    setEmitindo(true); setErro(null); setAviso(null);
    try {
      const r = await authFetch(BACKEND_URL + "/notas/emitir", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vendaId: venda._id, cpfCliente: cpf.replace(/\D/g, "") }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        setPedindoCpf(false);
        avisarPai("autorizada", d.notaId);
      } else if (r.status === 202) {
        // Resultado incerto: nao emitir de novo antes de consultar
        setPedindoCpf(false);
        setAviso(d.erro || "Nota em processamento.");
        avisarPai("processando", d.notaId);
      } else {
        const det = d.faltando?.length ? " Falta: " + d.faltando.join(", ")
                  : d.detalhes?.length ? " " + d.detalhes.join("; ") : "";
        setErro((d.erro || "Falha ao emitir") + det);
        if (d.status) avisarPai(d.status, d.notaId);
      }
    } catch { setErro("Erro de conexao ao emitir a nota."); }
    setEmitindo(false);
  }

  async function consultar() {
    const id = venda.notaFiscalId || nota?._id;
    if (!id) return;
    setEmitindo(true); setErro(null); setAviso(null);
    try {
      const r = await authFetch(BACKEND_URL + "/notas/" + id + "/consultar", { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) setErro(d.erro || "Falha ao consultar");
      else {
        if (d.mensagem) setAviso(d.mensagem);
        avisarPai(d.status, id);
        carregarNota(id);
      }
    } catch { setErro("Erro de conexao ao consultar."); }
    setEmitindo(false);
  }

  async function cancelar() {
    if (motivo.trim().length < 15) { setErro("Escreva o motivo com pelo menos 15 caracteres (exigencia da SEFAZ)."); return; }
    setEmitindo(true); setErro(null);
    try {
      const r = await authFetch(BACKEND_URL + "/notas/" + nota._id + "/cancelar", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ motivo: motivo.trim() }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) setErro(d.erro || "Falha ao cancelar");
      else { setCancelando(false); setMotivo(""); avisarPai("cancelada", nota._id); carregarNota(nota._id); }
    } catch { setErro("Erro de conexao ao cancelar."); }
    setEmitindo(false);
  }

  const caixa = (bg, borda, cor) => ({ marginTop: 10, padding: "9px 11px", background: bg, border: `1px solid ${borda}`, borderRadius: 9, fontSize: 12, color: cor, lineHeight: 1.5 });
  const botaoPeq = (bg, cor) => ({ background: bg, color: cor, border: "none", borderRadius: 7, padding: "6px 10px", fontWeight: 700, fontSize: 11, cursor: "pointer" });
  const mensagens = (
    <>
      {aviso && <div style={caixa("#fef3c7", "#fcd34d", "#92400e")}>{aviso}</div>}
      {erro && <div style={caixa("#fee2e2", "#ef4444", "#991b1b")}>{erro}</div>}
    </>
  );

  // XML guardado no nosso servidor (emissão direta): baixa com o login
  async function baixarXml() {
    try {
      const r = await authFetch(BACKEND_URL + nota.xmlUrl);
      if (!r.ok) { const d = await r.json().catch(() => ({})); setErro(d.erro || "Não foi possível baixar o XML"); return; }
      const blob = await r.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = `NFCe-${nota.chave || nota._id}.xml`; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch { setErro("Erro de conexão ao baixar o XML."); }
  }

  // Autorizada: numero, DANFE e cancelamento dentro do prazo
  if (status === "autorizada") {
    const minutos = nota?.dataAutorizacao ? (Date.now() - new Date(nota.dataAutorizacao).getTime()) / 60000 : 999;
    const prazo = Number(nota?.prazoCancelamentoMin) || 30;   // PR direto: 24h; provedores: 30 min
    const resta = Math.max(0, prazo - minutos);
    const restaTexto = resta >= 60 ? `${Math.floor(resta / 60)} h` : `${Math.floor(resta)} min`;
    return (
      <div onClick={e => e.stopPropagation()}>
        <div style={caixa("#d1fae5", "#a7f3d0", "#065f46")}>
          <div style={{ fontWeight: 700 }}>🧾 NFC-e {nota?.numero ? `nº ${nota.numero}` : ""} autorizada{nota?.ambiente === "homologacao" ? " (homologação, sem valor fiscal)" : ""}</div>
          {nota?.chave && <div style={{ fontSize: 10.5, fontFamily: "monospace", color: "#047857", marginTop: 3, wordBreak: "break-all" }}>chave {nota.chave}</div>}
          <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
            {nota?.danfeUrl && <a href={nota.danfeUrl} target="_blank" rel="noreferrer" style={{ ...botaoPeq("#065f46", "#fff"), textDecoration: "none" }}>Abrir DANFE</a>}
            {nota?.xmlUrl?.startsWith("/") && <button onClick={baixarXml} style={botaoPeq("#065f46", "#fff")}>Baixar XML</button>}
            {nota?.urlConsulta && nota?.chave && <a href={nota.urlConsulta} target="_blank" rel="noreferrer" style={{ ...botaoPeq("#fff", "#065f46"), textDecoration: "none", border: "1px solid #a7f3d0" }}>Consultar na SEFAZ</a>}
            {minutos <= prazo && !cancelando && <button onClick={() => setCancelando(true)} style={botaoPeq("#fff", "#b91c1c")}>Cancelar nota ({restaTexto})</button>}
          </div>
          {cancelando && (
            <div style={{ marginTop: 8 }}>
              <input value={motivo} onChange={e => setMotivo(e.target.value)} placeholder="Motivo (mínimo 15 caracteres)"
                style={{ width: "100%", padding: "7px 9px", border: "1.5px solid #fca5a5", borderRadius: 7, fontSize: 12, boxSizing: "border-box" }} />
              <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                <button onClick={cancelar} disabled={emitindo} style={botaoPeq("#b91c1c", "#fff")}>{emitindo ? "Cancelando..." : "Confirmar cancelamento"}</button>
                <button onClick={() => { setCancelando(false); setErro(null); }} style={botaoPeq("#f0f0f0", "#555")}>Voltar</button>
              </div>
            </div>
          )}
        </div>
        {mensagens}
      </div>
    );
  }

  // Em processamento: so consultar (emitir de novo arrisca nota em dobro)
  if (status === "processando") {
    return (
      <div onClick={e => e.stopPropagation()}>
        <div style={caixa("#fef3c7", "#fcd34d", "#92400e")}>
          <div style={{ fontWeight: 700 }}>⏳ Nota em processamento</div>
          <div style={{ marginTop: 3 }}>A SEFAZ ainda não confirmou. Consulte antes de tentar de novo.</div>
          <button onClick={consultar} disabled={emitindo} style={{ ...botaoPeq("#92400e", "#fff"), marginTop: 6 }}>{emitindo ? "Consultando..." : "Consultar agora"}</button>
        </div>
        {mensagens}
      </div>
    );
  }

  return (
    <div style={{ marginTop: 10 }} onClick={e => e.stopPropagation()}>
      {/* Tentativa anterior que nao deu certo: mostra o porque */}
      {(status === "rejeitada" || status === "erro") && nota?.mensagemErro && (
        <div style={{ ...caixa("#fee2e2", "#fecaca", "#991b1b"), marginTop: 0, marginBottom: 8 }}>
          <strong>{status === "rejeitada" ? "Nota rejeitada" : "Última tentativa falhou"}:</strong> {nota.mensagemErro}
        </div>
      )}
      {status === "cancelada" && (
        <div style={{ ...caixa("#f5f5f5", "#e5e5e5", "#555"), marginTop: 0, marginBottom: 8 }}>🚫 A nota desta venda foi cancelada.</div>
      )}
      {!pedindoCpf ? (
        <button onClick={() => setPedindoCpf(true)} style={{ width: "100%", background: "#fff", color: "#7b1a0a", border: "1.5px solid #7b1a0a", borderRadius: 8, padding: "8px 0", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>
          🧾 {status === "sem_nota" ? "Emitir NFC-e" : "Emitir NFC-e de novo"}
        </button>
      ) : (
        <div style={{ background: "#faf9f8", borderRadius: 10, padding: 10 }}>
          <div style={{ fontSize: 11, color: "#888", marginBottom: 4 }}>CPF na nota (opcional)</div>
          <input value={cpf} onChange={e => setCpf(e.target.value)} placeholder="somente numeros"
            style={{ width: "100%", padding: "7px 10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 13, outline: "none", boxSizing: "border-box", marginBottom: 8 }} />
          <div style={{ display: "flex", gap: 6 }}>
            <button onClick={emitir} disabled={emitindo} style={{ flex: 2, background: "linear-gradient(135deg,#065f46,#10b981)", color: "#fff", border: "none", borderRadius: 8, padding: "9px 0", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>
              {emitindo ? "Emitindo..." : "Confirmar emissao"}
            </button>
            <button onClick={() => { setPedindoCpf(false); setErro(null); }} style={{ flex: 1, background: "#f0f0f0", color: "#555", border: "none", borderRadius: 8, padding: "9px 0", fontWeight: 600, fontSize: 12, cursor: "pointer" }}>
              Cancelar
            </button>
          </div>
        </div>
      )}
      {mensagens}
    </div>
  );
}

// ── CERTIFICADO DIGITAL A1 ────────────────────────────────────
function CertificadoConfig() {
  const [status, setStatus] = useState(null);
  const [arquivo, setArquivo] = useState(null);
  const [senha, setSenha] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [msg, setMsg] = useState(null);

  function showMsg(texto, tipo = "ok") { setMsg({ texto, tipo }); setTimeout(() => setMsg(null), 6000); }

  async function carregar() {
    try {
      const r = await authFetch(BACKEND_URL + "/fiscal/certificado");
      if (r.ok) setStatus(await r.json());
    } catch {}
  }
  useEffect(() => { carregar(); }, []);

  async function enviar() {
    if (!arquivo) return showMsg("Selecione o arquivo .pfx ou .p12", "erro");
    if (!senha) return showMsg("Informe a senha do certificado", "erro");
    setEnviando(true);
    try {
      // Converte o arquivo para base64 sem estourar a pilha em arquivos maiores
      const buf = await arquivo.arrayBuffer();
      let bin = "";
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      }
      const base64 = btoa(bin);

      const r = await authFetch(BACKEND_URL + "/fiscal/certificado", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ certBase64: base64, senha }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { showMsg(d.erro || "Falha ao enviar o certificado", "erro"); }
      else {
        showMsg(`Certificado de ${d.titular} instalado! Valido ate ${new Date(d.validoAte).toLocaleDateString("pt-BR")}.`);
        setArquivo(null); setSenha("");
        await carregar();
      }
    } catch (e) {
      showMsg("Erro ao processar o arquivo: " + e.message, "erro");
    }
    setEnviando(false);
  }

  async function testar() {
    try {
      const r = await authFetch(BACKEND_URL + "/fiscal/certificado/testar", { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (r.ok) showMsg(`OK — ${d.titular} (CNPJ ${d.cnpj || "n/d"})`);
      else showMsg(d.erro || "Falha no teste", "erro");
    } catch { showMsg("Erro de conexao", "erro"); }
  }

  async function remover() {
    if (!window.confirm("Remover o certificado? Sera necessario enviar o arquivo de novo para emitir notas.")) return;
    try {
      const r = await authFetch(BACKEND_URL + "/fiscal/certificado", { method: "DELETE" });
      if (r.ok) { showMsg("Certificado removido."); await carregar(); }
    } catch { showMsg("Erro ao remover", "erro"); }
  }

  const inp = { width: "100%", padding: "8px 10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 13, color: "#333", outline: "none", boxSizing: "border-box" };

  return (
    <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🔐 Certificado Digital A1</div>

      {/* Alerta se a chave de cifra nao estiver no servidor */}
      {status && status.chaveCifraOk === false && (
        <div style={{ background: "#fee2e2", border: "1px solid #ef4444", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#991b1b", lineHeight: 1.6 }}>
          ⚠️ <strong>CERT_ENCRYPTION_KEY nao configurada no servidor.</strong><br />
          Sem ela o certificado nao pode ser guardado com seguranca. Adicione a variavel no .env do backend e reinicie.
        </div>
      )}

      {/* Status atual */}
      {status?.configurado ? (
        <div style={{
          padding: 12, borderRadius: 10,
          background: status.vencido ? "#fee2e2" : status.vencendo ? "#fef3c7" : "#d1fae5",
          border: "1.5px solid " + (status.vencido ? "#ef4444" : status.vencendo ? "#f59e0b" : "#10b981"),
        }}>
          <div style={{ fontWeight: 700, fontSize: 13, color: status.vencido ? "#991b1b" : status.vencendo ? "#92400e" : "#065f46" }}>
            {status.vencido ? "❌ Certificado VENCIDO" : status.vencendo ? "⚠️ Vencendo em breve" : "✅ Certificado instalado"}
          </div>
          <div style={{ fontSize: 12, color: "#555", marginTop: 6, lineHeight: 1.7 }}>
            <strong>{status.titular}</strong><br />
            {status.cnpj && <>CNPJ: {status.cnpj}<br /></>}
            Valido ate: <strong>{status.validoAte ? new Date(status.validoAte).toLocaleDateString("pt-BR") : "—"}</strong>
            {status.diasRestantes !== null && !status.vencido && ` (${status.diasRestantes} dias)`}
            {status.emissor && <><br />Emissor: {status.emissor}</>}
          </div>
          <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
            <button onClick={testar} style={{ flex: 1, background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe", borderRadius: 8, padding: "7px 0", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
              Testar leitura
            </button>
            <button onClick={remover} style={{ background: "#fee2e2", color: "#ef4444", border: "1px solid #fca5a5", borderRadius: 8, padding: "7px 14px", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
              Remover
            </button>
          </div>
        </div>
      ) : (
        <div style={{ padding: 12, borderRadius: 10, background: "#f5f5f5", border: "1.5px solid #e0e0e0", fontSize: 13, color: "#666" }}>
          Nenhum certificado instalado.
        </div>
      )}

      {/* Upload */}
      <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#666", marginBottom: 8 }}>
          {status?.configurado ? "Substituir certificado" : "Enviar certificado"}
        </div>
        <div style={{ fontSize: 11, color: "#888", marginBottom: 3 }}>Arquivo .pfx ou .p12</div>
        <input type="file" accept=".pfx,.p12" onChange={e => setArquivo(e.target.files?.[0] || null)}
          style={{ ...inp, padding: "7px", fontSize: 12 }} />
        <div style={{ fontSize: 11, color: "#888", margin: "8px 0 3px" }}>Senha do certificado</div>
        <input type="password" value={senha} onChange={e => setSenha(e.target.value)} placeholder="senha do arquivo" style={inp} />
        <button onClick={enviar} disabled={enviando || !arquivo || !senha}
          style={{
            width: "100%", marginTop: 10, background: (enviando || !arquivo || !senha) ? "#ccc" : "linear-gradient(135deg,#7b1a0a,#c0392b)",
            color: "#fff", border: "none", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 14,
            cursor: (enviando || !arquivo || !senha) ? "not-allowed" : "pointer",
          }}>
          {enviando ? "Validando e enviando..." : "🔐 Instalar certificado"}
        </button>
      </div>

      {msg && (
        <div style={{ padding: "10px 14px", borderRadius: 10, background: msg.tipo === "ok" ? "#d1fae5" : "#fee2e2", color: msg.tipo === "ok" ? "#065f46" : "#991b1b", fontSize: 12, fontWeight: 600, lineHeight: 1.5 }}>
          {msg.texto}
        </div>
      )}

      <div style={{ background: "#faf9f8", borderRadius: 10, padding: "10px 12px", fontSize: 11, color: "#888", lineHeight: 1.6 }}>
        🔒 O arquivo e a senha sao <strong>cifrados (AES-256-GCM)</strong> antes de ir para o banco. A chave de cifra
        fica so no servidor, numa variavel de ambiente — um backup do banco, sozinho, nao permite assinar nada.<br /><br />
        A senha e validada de verdade na hora do envio: se estiver errada, o arquivo nem abre e o envio e recusado.
      </div>
    </div>
  );
}

// ── CONFIGURAÇÃO FISCAL (NFC-e) ───────────────────────────────
function FiscalConfig() {
  const [cfg, setCfg] = useState(null);
  const [status, setStatus] = useState(null);
  const [carregando, setCarregando] = useState(true);
  const [salvando, setSalvando] = useState(false);
  const [msg, setMsg] = useState(null);

  function showMsg(texto, tipo = "ok") { setMsg({ texto, tipo }); setTimeout(() => setMsg(null), 4000); }

  async function carregar() {
    setCarregando(true);
    try {
      const [rc, rs] = await Promise.all([
        authFetch(BACKEND_URL + "/config/fiscal"),
        authFetch(BACKEND_URL + "/config/fiscal/status"),
      ]);
      if (rc.ok) setCfg(await rc.json());
      if (rs.ok) setStatus(await rs.json());
    } catch { showMsg("Erro ao carregar configuracao fiscal.", "erro"); }
    setCarregando(false);
  }
  useEffect(() => { carregar(); }, []);

  async function salvar() {
    setSalvando(true);
    try {
      const r = await authFetch(BACKEND_URL + "/config/fiscal", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cfg),
      });
      if (!r.ok) { const e = await r.json().catch(() => ({})); showMsg(e.erro || "Erro ao salvar.", "erro"); }
      else { setCfg(await r.json()); showMsg("Configuracao fiscal salva!"); await carregar(); }
    } catch { showMsg("Erro de conexao.", "erro"); }
    setSalvando(false);
  }

  const set = (campo, v) => setCfg(p => ({ ...p, [campo]: v }));
  const setEnd = (campo, v) => setCfg(p => ({ ...p, endereco: { ...p.endereco, [campo]: v } }));
  const setResp = (campo, v) => setCfg(p => ({ ...p, respTec: { ...(p.respTec || {}), [campo]: v } }));

  // Confere o token salvo sem emitir nada
  const [testando, setTestando] = useState(false);
  const [teste, setTeste] = useState(null);
  async function testarToken() {
    setTestando(true); setTeste(null);
    try {
      const r = await authFetch(BACKEND_URL + "/config/fiscal/testar", { method: "POST" });
      setTeste(await r.json().catch(() => ({ ok: false, mensagem: "Resposta invalida" })));
    } catch { setTeste({ ok: false, mensagem: "Erro de conexao." }); }
    setTestando(false);
  }

  // Busca o codigo IBGE pelo nome do municipio (API oficial, via backend).
  // Evita tabela fixa no codigo, que e onde nascem os erros de digitacao.
  const [sugestoesMun, setSugestoesMun] = useState([]);
  const [erroMun, setErroMun] = useState("");
  const timerMun = useRef(null);
  useEffect(() => () => { if (timerMun.current) clearTimeout(timerMun.current); }, []);

  function buscarMunicipio(texto) {
    setErroMun("");
    if (timerMun.current) clearTimeout(timerMun.current);
    if (!texto || texto.trim().length < 2) { setSugestoesMun([]); return; }
    timerMun.current = setTimeout(async () => {
      try {
        const uf = (cfg.endereco?.uf || "PR").toUpperCase();
        const r = await authFetch(BACKEND_URL + "/fiscal/municipios?uf=" + uf + "&busca=" + encodeURIComponent(texto));
        if (!r.ok) { const e = await r.json().catch(() => ({})); setErroMun(e.erro || "Falha na busca"); setSugestoesMun([]); return; }
        setSugestoesMun(await r.json());
      } catch { setErroMun("Sem conexao para buscar o municipio"); setSugestoesMun([]); }
    }, 350);
  }
  const setPad = (campo, v) => setCfg(p => ({ ...p, padroes: { ...p.padroes, [campo]: v } }));

  const inp = { width: "100%", padding: "8px 10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 13, color: "#333", outline: "none", boxSizing: "border-box" };
  const lbl = { fontSize: 11, color: "#888", marginBottom: 3 };

  if (carregando) return <div style={{ background: "#fff", borderRadius: 14, padding: 20, textAlign: "center", color: "#888" }}>Carregando...</div>;
  if (!cfg) return <div style={{ background: "#fff", borderRadius: 14, padding: 20, textAlign: "center", color: "#ef4444" }}>Nao foi possivel carregar.</div>;

  return (
    <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🧾 Nota Fiscal (NFC-e)</div>

      <div style={{ background: "#fef3c7", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#92400e", lineHeight: 1.6 }}>
        ⚠️ <strong>Os valores fiscais (NCM, CFOP, CSOSN) devem vir do seu contador.</strong> Preencher errado gera multa.<br /><br />
        A emissao e <strong>sob demanda</strong>: nenhuma nota vai para a SEFAZ sem alguem clicar em "Emitir".
      </div>

      {/* Status */}
      {status && (
        <div style={{ padding: 12, borderRadius: 10, background: status.pronto ? "#d1fae5" : "#f5f5f5", border: "1.5px solid " + (status.pronto ? "#10b981" : "#e0e0e0") }}>
          <div style={{ fontWeight: 700, fontSize: 13, color: status.pronto ? "#065f46" : "#555" }}>
            {status.pronto ? "✅ Pronto para emitir" : "⚙️ Configuracao incompleta"}
            {cfg.ambiente === "homologacao" && <span style={{ marginLeft: 8, background: "#fef3c7", color: "#92400e", borderRadius: 8, padding: "2px 8px", fontSize: 11 }}>HOMOLOGACAO (teste)</span>}
          </div>
          {status.faltando?.length > 0 && (
            <div style={{ fontSize: 12, color: "#888", marginTop: 6 }}>Falta: {status.faltando.join(", ")}</div>
          )}
        </div>
      )}

      <Toggle value={cfg.ativo} onChange={v => set("ativo", v)} label="Habilitar emissao de NFC-e" sub="Libera o botao de emitir nas vendas" />

      {/* Ambiente */}
      <div>
        <div style={lbl}>Ambiente</div>
        <select value={cfg.ambiente} onChange={e => set("ambiente", e.target.value)} style={inp}>
          <option value="homologacao">Homologacao (teste — notas sem valor fiscal)</option>
          <option value="producao">Producao (notas reais)</option>
        </select>
        <div style={{ fontSize: 11, color: "#888", marginTop: 4 }}>Teste tudo em homologacao antes de virar para producao.</div>
      </div>

      {/* Forma de emissão */}
      <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#666", marginBottom: 8 }}>Como a nota é emitida</div>
        <div style={{ display: "flex", gap: 8 }}>
          <div style={{ flex: 1 }}>
            <div style={lbl}>Emissão</div>
            <select value={cfg.provedor} onChange={e => set("provedor", e.target.value)} style={inp}>
              <option value="">— escolher —</option>
              <option value="sefapr">Direto na SEFA-PR (sem custo)</option>
              <option value="focusnfe">Focus NFe (provedor pago)</option>
              <option value="plugnotas">PlugNotas</option>
              <option value="webmania">WebmaniaBR</option>
              <option value="nfeio">NFe.io</option>
            </select>
          </div>
          {cfg.provedor !== "sefapr" && (
            <div style={{ flex: 2 }}>
              <div style={lbl}>Token da API {cfg.apiTokenPreenchido && <span style={{ color: "#10b981" }}>✓ salvo</span>}</div>
              <input type="password" value={cfg.apiToken || ""} onChange={e => set("apiToken", e.target.value)} placeholder="cole o token" style={inp} />
            </div>
          )}
        </div>
        {cfg.provedor === "sefapr" && (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
              <button onClick={testarToken} disabled={testando} style={{ background: "#fff", color: "#1d4ed8", border: "1.5px solid #93c5fd", borderRadius: 8, padding: "6px 12px", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>
                {testando ? "Testando..." : "Testar certificado e conexão com a SEFA-PR"}
              </button>
              {teste && <span style={{ fontSize: 12, fontWeight: 600, color: teste.ok ? "#065f46" : "#b91c1c" }}>{teste.ok ? "✅ " : "❌ "}{teste.mensagem}</span>}
            </div>
            <div style={{ marginTop: 10, background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#1e3a8a", lineHeight: 1.6 }}>
              <strong>Emissão direta: o sistema assina e envia a nota à SEFA-PR, sem intermediário.</strong>
              <ol style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                <li>Enviar o <strong>certificado A1</strong> (.pfx e senha) na seção Certificado, aqui embaixo.</li>
                <li>Gerar o <strong>CSC</strong> no portal Receita/PR (DF-e → NFC-e → CSC → Controle) e colar com o ID no campo CSC. Um para homologação, outro para produção.</li>
                <li>No portal Receita/PR, pedir no <strong>UPD</strong> o cadastro do sistema de uso próprio e a Autorização de Uso para o modelo 65 (quem faz é a empresa ou o contador).</li>
                <li>Com tudo salvo, usar "Testar" acima. Depois emitir uma nota em homologação antes de virar para produção.</li>
              </ol>
              <div style={{ marginTop: 6 }}>O XML de cada nota fica guardado aqui (botão "Baixar XML" na venda) para o contador. No Paraná a NFC-e pode ser cancelada em até 24 horas.</div>
            </div>
          </>
        )}
        {cfg.provedor === "focusnfe" && (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
              <button onClick={testarToken} disabled={testando || !cfg.apiTokenPreenchido} style={{ background: "#fff", color: "#1d4ed8", border: "1.5px solid #93c5fd", borderRadius: 8, padding: "6px 12px", fontWeight: 700, fontSize: 12, cursor: cfg.apiTokenPreenchido ? "pointer" : "not-allowed" }}>
                {testando ? "Testando..." : "Testar token salvo"}
              </button>
              {teste && <span style={{ fontSize: 12, fontWeight: 600, color: teste.ok ? "#065f46" : "#b91c1c" }}>{teste.ok ? "✅ " : "❌ "}{teste.mensagem}</span>}
            </div>
            <div style={{ marginTop: 10, background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#1e3a8a", lineHeight: 1.6 }}>
              <strong>Na Focus NFe, o cadastro da empresa é feito no painel deles:</strong>
              <ol style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                <li>Criar a conta em focusnfe.com.br (tem período de teste).</li>
                <li>Cadastrar a empresa: CNPJ, Inscrição Estadual, endereço e regime (Simples Nacional).</li>
                <li>Enviar o certificado A1 (.pfx) e a senha <em>no painel da Focus</em>.</li>
                <li>Informar o <strong>CSC</strong> e o <strong>ID do CSC</strong> de homologação (e depois os de produção), gerados no portal da SEFAZ-PR.</li>
                <li>Habilitar NFC-e para a empresa e copiar o <strong>token de homologação</strong> para o campo acima.</li>
              </ol>
              <div style={{ marginTop: 6 }}>Com a Focus, os campos de CSC e endereço desta tela não são usados. O CNPJ, sim.</div>
            </div>
          </>
        )}
      </div>

      {/* Como os pagamentos e impostos vao para a nota */}
      <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#666", marginBottom: 4 }}>Pagamentos e PIS/COFINS na nota</div>
        <div style={{ fontSize: 11, color: "#888", marginBottom: 8 }}>Crédito e débito vão separados, como o caixa marcou. "Cartão" abaixo vale só para venda antiga, registrada antes da separação, e o Pix não diz se é estático ou dinâmico. Confirme com o contador.</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 140 }}>
            <div style={lbl}>Cartão sem crédito/débito</div>
            <select value={cfg.cartaoCodigo || "03"} onChange={e => set("cartaoCodigo", e.target.value)} style={inp}>
              <option value="03">03 - Crédito</option>
              <option value="04">04 - Débito</option>
            </select>
          </div>
          <div style={{ flex: 1, minWidth: 140 }}>
            <div style={lbl}>Pix</div>
            <select value={cfg.pixCodigo || "20"} onChange={e => set("pixCodigo", e.target.value)} style={inp}>
              <option value="20">20 - Estático (QR ou chave fixa)</option>
              <option value="17">17 - Dinâmico (gerado na maquininha)</option>
            </select>
          </div>
          <div style={{ flex: 1, minWidth: 110 }}>
            <div style={lbl}>CST do PIS</div>
            <select value={cfg.pisCst || "49"} onChange={e => set("pisCst", e.target.value)} style={inp}>
              {["49", "99", "07", "08", "04", "06", "09", "01"].map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div style={{ flex: 1, minWidth: 110 }}>
            <div style={lbl}>CST da COFINS</div>
            <select value={cfg.cofinsCst || "49"} onChange={e => set("cofinsCst", e.target.value)} style={inp}>
              {["49", "99", "07", "08", "04", "06", "09", "01"].map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        </div>
      </div>

      {/* CSC */}
      <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#666", marginBottom: 8 }}>
          CSC (gerado no portal da SEFAZ){cfg.provedor === "focusnfe" && <span style={{ fontWeight: 500, color: "#1d4ed8" }}> — na Focus NFe vai no painel deles, junto com a série e o próximo número</span>}
          {cfg.provedor === "sefapr" && <span style={{ fontWeight: 500, color: "#1d4ed8" }}> — o do ambiente escolhido acima ({cfg.ambiente === "producao" ? "produção" : "homologação"})</span>}
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <div style={{ flex: 2, minWidth: 180 }}>
            <div style={lbl}>CSC {cfg.cscPreenchido && <span style={{ color: "#10b981" }}>✓ salvo</span>}</div>
            <input type="password" value={cfg.csc || ""} onChange={e => set("csc", e.target.value)} placeholder="codigo de seguranca" style={inp} />
          </div>
          <div style={{ flex: 1, minWidth: 90 }}>
            <div style={lbl}>ID do CSC</div>
            <input value={cfg.cscId || ""} onChange={e => set("cscId", e.target.value)} placeholder="000001" inputMode="numeric" style={{ ...inp, ...(cfg.cscId && !/^\d{1,6}$/.test(String(cfg.cscId).trim()) ? { borderColor: "#ef4444" } : {}) }} />
            {/* A SEFA-PR só aceita até 6 dígitos; o 1º teste foi com 46672345 (o começo do CNPJ) */}
            {cfg.cscId && !/^\d{1,6}$/.test(String(cfg.cscId).trim()) && <div style={{ fontSize: 11, color: "#b91c1c", marginTop: 3 }}>O ID tem até 6 dígitos (ex.: 1 ou 000001), na mesma linha do CSC no portal. Não é o CNPJ.</div>}
          </div>
          {/* Na Focus a numeração é dela: série e próximo número ficam no cadastro
              da empresa lá. Este campo só vale na emissão direta. */}
          {cfg.provedor !== "focusnfe" && (
            <div style={{ flex: 1, minWidth: 70 }}>
              <div style={lbl}>Serie</div>
              <input type="number" value={cfg.serie || 1} onChange={e => set("serie", e.target.value)} style={inp} />
            </div>
          )}
          {cfg.provedor === "sefapr" && (
            <div style={{ flex: 1, minWidth: 110 }}>
              <div style={lbl}>Próximo nº da nota</div>
              <input type="number" min="1" value={cfg.proximoNumero ?? ""} onChange={e => set("proximoNumero", e.target.value)} style={inp} />
            </div>
          )}
        </div>
        {/* A SEFA-PR exige o grupo do responsável técnico (1º teste: SEFAZ 972).
            Sistema de uso próprio: vai o CNPJ da empresa com um contato dela. */}
        {cfg.provedor === "sefapr" && (
          <div style={{ marginTop: 10 }}>
            <div style={{ ...lbl, marginBottom: 2 }}>Responsável técnico do sistema <span style={{ color: "#888", fontWeight: 400 }}>— obrigatório no PR. Como o sistema é da própria empresa, vai o CNPJ dela com este contato.</span></div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <div style={{ flex: 2, minWidth: 160 }}>
                <div style={lbl}>Nome do contato</div>
                <input value={cfg.respTec?.contato || ""} onChange={e => setResp("contato", e.target.value)} placeholder={cfg.razaoSocial || "nome"} maxLength={60} style={inp} />
              </div>
              <div style={{ flex: 2, minWidth: 180 }}>
                <div style={lbl}>E-mail</div>
                <input type="email" value={cfg.respTec?.email || ""} onChange={e => setResp("email", e.target.value)} placeholder="contato@empresa.com" maxLength={60} style={inp} />
              </div>
              <div style={{ flex: 1, minWidth: 130 }}>
                <div style={lbl}>Telefone (com DDD)</div>
                <input value={cfg.respTec?.fone || ""} onChange={e => setResp("fone", e.target.value)} placeholder="43999990000" inputMode="tel" maxLength={20} style={inp} />
              </div>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6 }}>
              <div style={{ flex: 1, minWidth: 90 }}>
                <div style={lbl}>ID do CSRT</div>
                <input value={cfg.respTec?.idCSRT || ""} onChange={e => setResp("idCSRT", e.target.value)} placeholder="01" inputMode="numeric" maxLength={2} style={inp} />
              </div>
              <div style={{ flex: 3, minWidth: 200 }}>
                <div style={lbl}>CSRT {cfg.csrtPreenchido && <span style={{ color: "#10b981" }}>✓ salvo</span>}</div>
                <input type="password" value={cfg.respTec?.csrt || ""} onChange={e => setResp("csrt", e.target.value)} placeholder="código gerado no UPD (Receita/PR)" style={inp} />
              </div>
            </div>
            <div style={{ fontSize: 11, color: "#888", marginTop: 3 }}>O CSRT é gerado no UPD depois do cadastro da empresa como fornecedor de sistema (uso próprio). Até lá, deixe em branco.</div>
          </div>
        )}
        {cfg.provedor === "sefapr" && (
          <div style={{ fontSize: 11, color: "#888", marginTop: 6 }}>
            Se a empresa já emitiu NFC-e por outro sistema nesta série, informe aqui o último número + 1 para continuar a sequência. Senão, deixe 1.
          </div>
        )}
      </div>

      {/* Emitente */}
      <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#666", marginBottom: 8 }}>Dados da empresa</div>
        <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
          <div style={{ flex: 1 }}><div style={lbl}>CNPJ</div><input value={cfg.cnpj || ""} onChange={e => set("cnpj", e.target.value)} placeholder="00.000.000/0001-00" style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>Inscricao Estadual</div><input value={cfg.ie || ""} onChange={e => set("ie", e.target.value)} style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>CRT</div>
            <select value={cfg.crt || "1"} onChange={e => set("crt", e.target.value)} style={inp}>
              <option value="1">1 - Simples Nacional</option>
              <option value="2">2 - Simples Nacional (excesso)</option>
              <option value="3">3 - Regime Normal</option>
            </select>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
          <div style={{ flex: 1 }}><div style={lbl}>Razao social</div><input value={cfg.razaoSocial || ""} onChange={e => set("razaoSocial", e.target.value)} style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>Nome fantasia</div><input value={cfg.nomeFantasia || ""} onChange={e => set("nomeFantasia", e.target.value)} style={inp} /></div>
        </div>
        <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
          <div style={{ flex: 3 }}><div style={lbl}>Logradouro</div><input value={cfg.endereco?.logradouro || ""} onChange={e => setEnd("logradouro", e.target.value)} style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>Numero</div><input value={cfg.endereco?.numero || ""} onChange={e => setEnd("numero", e.target.value)} style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>Complemento</div><input value={cfg.endereco?.complemento || ""} onChange={e => setEnd("complemento", e.target.value)} placeholder="Sala, loja..." style={inp} /></div>
        </div>
        <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
          <div style={{ flex: 1 }}><div style={lbl}>Bairro</div><input value={cfg.endereco?.bairro || ""} onChange={e => setEnd("bairro", e.target.value)} style={inp} /></div>
          <div style={{ flex: 2, position: "relative" }}>
            <div style={lbl}>Municipio</div>
            <input
              value={cfg.endereco?.municipio || ""}
              onChange={e => { setEnd("municipio", e.target.value); buscarMunicipio(e.target.value); }}
              onFocus={() => { if ((cfg.endereco?.municipio || "").length >= 2) buscarMunicipio(cfg.endereco.municipio); }}
              placeholder="digite para buscar"
              style={inp}
            />
            {sugestoesMun.length > 0 && (
              <div style={{ position: "absolute", top: "100%", left: 0, right: 0, zIndex: 30, background: "#fff", border: "1.5px solid #e0e0e0", borderRadius: 8, marginTop: 2, maxHeight: 190, overflowY: "auto", boxShadow: "0 4px 16px rgba(0,0,0,0.12)" }}>
                {sugestoesMun.map(m => (
                  <div key={m.codigo}
                    onClick={() => { setEnd("municipio", m.nome); setEnd("codigoMunicipio", m.codigo); setSugestoesMun([]); }}
                    style={{ padding: "8px 10px", cursor: "pointer", fontSize: 13, borderBottom: "1px solid #f5f5f5", display: "flex", justifyContent: "space-between" }}
                    onMouseEnter={e => e.currentTarget.style.background = "#faf9f8"}
                    onMouseLeave={e => e.currentTarget.style.background = "#fff"}>
                    <span>{m.nome}</span>
                    <span style={{ color: "#aaa", fontSize: 11 }}>{m.codigo}</span>
                  </div>
                ))}
              </div>
            )}
            {erroMun && <div style={{ fontSize: 10, color: "#f59e0b", marginTop: 3 }}>{erroMun}</div>}
          </div>
          <div style={{ flex: 1 }}>
            <div style={lbl}>Cod. IBGE {cfg.endereco?.codigoMunicipio && <span style={{ color: "#10b981" }}>✓</span>}</div>
            <input value={cfg.endereco?.codigoMunicipio || ""} onChange={e => setEnd("codigoMunicipio", e.target.value)} placeholder="auto" style={inp} />
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <div style={{ flex: 1 }}><div style={lbl}>UF</div><input value={cfg.endereco?.uf || ""} onChange={e => setEnd("uf", e.target.value.toUpperCase().slice(0, 2))} maxLength={2} style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>CEP</div><input value={cfg.endereco?.cep || ""} onChange={e => setEnd("cep", e.target.value)} style={inp} /></div>
        </div>
      </div>

      {/* Padrões fiscais */}
      <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#666", marginBottom: 4 }}>Padroes fiscais</div>
        <div style={{ fontSize: 11, color: "#888", marginBottom: 8 }}>
          Usados nos itens do cardapio que nao tiverem configuracao propria. Peca ao contador.
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <div style={{ flex: 1 }}><div style={lbl}>NCM</div><input value={cfg.padroes?.ncm || ""} onChange={e => setPad("ncm", e.target.value)} placeholder="00000000" style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>CFOP</div><input value={cfg.padroes?.cfop || ""} onChange={e => setPad("cfop", e.target.value)} placeholder="5102" style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>CSOSN</div><input value={cfg.padroes?.csosn || ""} onChange={e => setPad("csosn", e.target.value)} placeholder="102" style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>Origem</div><input value={cfg.padroes?.origem || "0"} onChange={e => setPad("origem", e.target.value)} style={inp} /></div>
          <div style={{ flex: 1 }}><div style={lbl}>Unidade</div><input value={cfg.padroes?.unidade || "UN"} onChange={e => setPad("unidade", e.target.value)} style={inp} /></div>
        </div>
      </div>

      {msg && (
        <div style={{ padding: "10px 14px", borderRadius: 10, background: msg.tipo === "ok" ? "#d1fae5" : "#fee2e2", color: msg.tipo === "ok" ? "#065f46" : "#991b1b", fontSize: 13, fontWeight: 600 }}>
          {msg.texto}
        </div>
      )}

      <button onClick={salvar} disabled={salvando} style={{ background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "12px 0", fontWeight: 700, fontSize: 14, cursor: salvando ? "not-allowed" : "pointer", opacity: salvando ? 0.7 : 1 }}>
        {salvando ? "Salvando..." : "💾 Salvar configuracao fiscal"}
      </button>
    </div>
  );
}

// ── RESUMO FISCAL (faturamento total vs com nota) ─────────────
function ResumoFiscal() {
  const [dados, setDados] = useState(null);
  const [carregando, setCarregando] = useState(false);

  async function carregar() {
    setCarregando(true);
    try {
      const r = await authFetch(BACKEND_URL + "/notas/resumo");
      if (r.ok) setDados(await r.json());
    } catch {}
    setCarregando(false);
  }
  useEffect(() => { carregar(); }, []);

  if (!dados) {
    return (
      <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", textAlign: "center", color: "#888", fontSize: 13 }}>
        {carregando ? "Carregando..." : "Sem dados"}
      </div>
    );
  }

  const linha = (rotulo, valor, cor, negrito) => (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid #f5f5f5" }}>
      <span style={{ fontSize: 13, color: negrito ? "#1a1a1a" : "#666", fontWeight: negrito ? 700 : 400 }}>{rotulo}</span>
      <span style={{ fontSize: negrito ? 16 : 14, fontWeight: negrito ? 800 : 600, color: cor }}>{fmtBR(Number(valor))}</span>
    </div>
  );

  return (
    <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🧾 Faturamento x Notas (hoje)</div>
        <button onClick={carregar} style={{ background: "#f0f0f0", border: "none", borderRadius: 8, padding: "5px 10px", fontSize: 12, cursor: "pointer", color: "#555" }}>↻</button>
      </div>

      {linha("Faturamento total do dia", dados.faturamentoTotal, "#7b1a0a", true)}
      {linha("  Salao", dados.totalSalao, "#666")}
      {linha("  Delivery", dados.totalDelivery, "#666")}
      <div style={{ height: 8 }} />
      {linha("Com nota emitida", dados.comNotaEmitida, "#10b981")}
      {linha("Sem nota emitida", dados.semNotaEmitida, "#f59e0b")}

      <div style={{ fontSize: 11, color: "#888", marginTop: 8 }}>
        {dados.qtdComNota} de {dados.qtdVendas} vendas do salao com nota.
      </div>
      <div style={{ background: "#fef3c7", borderRadius: 8, padding: "8px 10px", fontSize: 11, color: "#92400e", marginTop: 6, lineHeight: 1.5 }}>
        ℹ️ {dados.observacao}
      </div>
    </div>
  );
}

// ── CLASSIFICAÇÃO FISCAL DO CARDÁPIO ──────────────────────────
// Mostra o código que vai na nota de cada item (o que está cadastrado) e só
// sugere para item novo, ainda sem código. O "Refazer todos" saiu em
// 01/12/2026: ele trocava os códigos conferidos pela contadora pelas regras.
function SugestoesFiscais() {
  const [dados, setDados] = useState(null);
  const [carregando, setCarregando] = useState(false);
  const [aplicando, setAplicando] = useState(false);
  const [msg, setMsg] = useState(null);
  const [filtro, setFiltro] = useState("todos");   // todos | vazios
  const [textoContador, setTextoContador] = useState(null);

  function showMsg(texto, tipo = "ok") { setMsg({ texto, tipo }); setTimeout(() => setMsg(null), 6000); }

  const carregar = useCallback(async () => {
    setCarregando(true);
    try {
      const r = await authFetch(BACKEND_URL + "/fiscal/sugestoes");
      if (r.ok) setDados(await r.json());
      else showMsg("Não foi possível carregar a classificação.", "erro");
    } catch { showMsg("Erro de conexão.", "erro"); }
    setCarregando(false);
  }, []);
  useEffect(() => { carregar(); }, [carregar]);

  // A taxa de entrega não é produto: vai como "outras despesas" e não tem código
  const ehTaxa = (i) => !!i.taxa || String(i.categoria || "").trim().toUpperCase() === "ENTREGA";
  const digitos = (v) => String(v || "").replace(/\D/g, "");
  const ncmLegivel = (v) => { const d = digitos(v); return d.length === 8 ? `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6)}` : (v || "-"); };
  const cestLegivel = (v) => { const d = digitos(v); return d.length === 7 ? `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5)}` : (v || ""); };
  const codigos = (f) => `NCM ${ncmLegivel(f.ncm)} · CFOP ${f.cfop || "-"} · CSOSN ${f.csosn || "-"}${cestLegivel(f.cest) ? " · CEST " + cestLegivel(f.cest) : ""}`;

  const produtos = dados ? dados.itens.filter(i => !ehTaxa(i)) : [];
  const vazios = produtos.filter(i => !i.jaPreenchido);

  async function preencherVazios() {
    if (!vazios.length) return;
    const aviso = `Preencher o código fiscal de ${vazios.length} item(ns) que ainda não têm?\n\nOs itens que já têm código não mudam.`;
    if (!window.confirm(aviso)) return;
    setAplicando(true);
    try {
      const r = await authFetch(BACKEND_URL + "/fiscal/sugestoes/aplicar", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: vazios.map(i => i.id) }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) showMsg(d.erro || "Falha ao preencher", "erro");
      else {
        showMsg(`${d.aplicados} item(ns) preenchido(s). Confira em Cardápio → editar item → dados fiscais.`);
        await carregar();
      }
    } catch { showMsg("Erro de conexão.", "erro"); }
    setAplicando(false);
  }

  // Texto puro para mandar no WhatsApp / e-mail do contador: o que está cadastrado
  function montarTextoContador() {
    if (!dados) return "";
    const linhas = [
      "CLASSIFICACAO FISCAL CADASTRADA - IMPERIO DOS ESPETOS",
      "Regime: Simples Nacional (CRT 1) | UF: PR | NFC-e modelo 65",
      "",
      "Producao propria (espetos, porcoes, doces, refeicoes): CFOP 5101 + CSOSN 102, sem CEST.",
      "Revenda sem ST (agua, balas, chiclete, pao de mel): CFOP 5102 + CSOSN 102, sem CEST.",
      "Revenda com ST (cerveja, refrigerante, energetico, suco nectar, ice, trufa): CFOP 5405 + CSOSN 500 + CEST.",
      "Taxa de entrega: vai na nota como \"outras despesas\", nao como item.",
      "",
      "Por favor confirme ou corrija cada linha:",
      "",
    ];
    const pad = (s, n) => String(s || "").padEnd(n).slice(0, n);
    linhas.push(pad("ITEM", 30) + pad("NCM", 12) + pad("CFOP", 6) + pad("CSOSN", 7) + "CEST");
    linhas.push("-".repeat(66));
    for (const i of produtos) {
      const f = i.jaPreenchido ? i.atual : (i.sugerido || {});
      linhas.push(
        pad(i.nome, 30) + pad(ncmLegivel(f.ncm), 12) + pad(f.cfop, 6) + pad(f.csosn, 7) +
        (cestLegivel(f.cest) || "-") + (i.jaPreenchido ? "" : "  (sem codigo: sugestao)")
      );
    }
    return linhas.join("\n");
  }

  async function copiarParaContador() {
    const txt = montarTextoContador();
    try {
      await navigator.clipboard.writeText(txt);
      showMsg("Tabela copiada! É só colar no WhatsApp do contador.");
    } catch {
      setTextoContador(txt);   // clipboard bloqueado: mostra para copiar na mão
    }
  }

  if (!dados) {
    return (
      <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", textAlign: "center", color: "#888", fontSize: 13 }}>
        {carregando ? "Carregando a classificação..." : "Sem dados"}
      </div>
    );
  }

  const visiveis = filtro === "vazios" ? vazios : dados.itens;
  const btn = (ativo) => ({
    flex: 1, padding: "6px 0", borderRadius: 8, border: "none", fontSize: 12, cursor: "pointer",
    background: ativo ? "#7b1a0a" : "#f0f0f0", color: ativo ? "#fff" : "#666", fontWeight: ativo ? 700 : 500,
  });
  const selo = (bg, fg, texto) => (
    <span style={{ fontSize: 9.5, fontWeight: 700, background: bg, color: fg, borderRadius: 20, padding: "2px 7px", whiteSpace: "nowrap" }}>{texto}</span>
  );

  return (
    <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🏷️ Classificação fiscal do cardápio</div>
        <button onClick={carregar} style={{ background: "#f0f0f0", border: "none", borderRadius: 8, padding: "5px 10px", fontSize: 12, cursor: "pointer", color: "#555" }}>↻</button>
      </div>

      <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: 10, padding: "10px 12px", fontSize: 11.5, color: "#1e3a8a", lineHeight: 1.6 }}>
        Estes são os códigos que <strong>vão na nota</strong> de cada item. Para mudar um item, use
        <strong> Cardápio → editar item → dados fiscais</strong>. A sugestão automática só serve
        para item novo, que ainda não tem código.
      </div>

      <div style={{ display: "flex", gap: 8 }}>
        {[["Itens", produtos.length], ["Com código", produtos.length - vazios.length], ["Sem código", vazios.length]].map(([r, v]) => (
          <div key={r} style={{ flex: 1, background: "#faf9f8", borderRadius: 10, padding: "8px 6px", textAlign: "center" }}>
            <div style={{ fontSize: 18, fontWeight: 800, color: r === "Sem código" && v ? "#b91c1c" : "#7b1a0a" }}>{v}</div>
            <div style={{ fontSize: 10, color: "#888" }}>{r}</div>
          </div>
        ))}
      </div>

      <div style={{ display: "flex", gap: 6 }}>
        <button onClick={() => setFiltro("todos")} style={btn(filtro === "todos")}>Todos</button>
        <button onClick={() => setFiltro("vazios")} style={btn(filtro === "vazios")}>Sem código ({vazios.length})</button>
      </div>

      <div style={{ maxHeight: 340, overflowY: "auto", border: "1px solid #f0f0f0", borderRadius: 10 }}>
        {visiveis.map(i => {
          const taxa = ehTaxa(i);
          return (
            <div key={i.id} style={{ padding: "8px 10px", borderBottom: "1px solid #f7f7f7", display: "flex", flexDirection: "column", gap: 3 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "#333" }}>{i.nome}</span>
                {taxa ? selo("#f3f4f6", "#555", "outras despesas")
                  : i.jaPreenchido ? selo("#d1fae5", "#065f46", "✓ na nota")
                  : selo("#fee2e2", "#991b1b", "sem código")}
              </div>
              {taxa ? (
                <div style={{ fontSize: 10.5, color: "#888", lineHeight: 1.45 }}>Vai na nota como "outras despesas". Não precisa de código.</div>
              ) : i.jaPreenchido ? (
                <div style={{ fontSize: 11, color: "#666", fontFamily: "monospace" }}>{codigos(i.atual)}</div>
              ) : (
                <>
                  <div style={{ fontSize: 11, color: "#92400e", fontFamily: "monospace" }}>Sugestão: {codigos(i.sugerido || {})}</div>
                  {i.nota && <div style={{ fontSize: 10.5, color: "#92400e", lineHeight: 1.45 }}>→ {i.nota}</div>}
                </>
              )}
            </div>
          );
        })}
        {!visiveis.length && <div style={{ padding: 16, textAlign: "center", color: "#aaa", fontSize: 12 }}>Todos os itens têm código.</div>}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {vazios.length > 0 && (
          <button onClick={preencherVazios} disabled={aplicando}
            style={{ background: aplicando ? "#ccc" : "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 14, cursor: aplicando ? "not-allowed" : "pointer" }}>
            {aplicando ? "Preenchendo..." : `✅ Preencher ${vazios.length === 1 ? "o item" : `os ${vazios.length} itens`} sem código`}
          </button>
        )}
        <button onClick={copiarParaContador}
          style={{ background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe", borderRadius: 8, padding: "9px 0", fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
          📋 Copiar a tabela para o contador
        </button>
      </div>

      {textoContador && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 11, color: "#888" }}>Não consegui copiar sozinho. Selecione e copie:</div>
          <textarea readOnly value={textoContador} onFocus={e => e.target.select()}
            style={{ width: "100%", height: 180, fontFamily: "monospace", fontSize: 10, padding: 8, border: "1.5px solid #e0e0e0", borderRadius: 8, boxSizing: "border-box" }} />
          <button onClick={() => setTextoContador(null)} style={{ background: "#f0f0f0", border: "none", borderRadius: 8, padding: "7px 0", fontSize: 12, cursor: "pointer", color: "#555" }}>Fechar</button>
        </div>
      )}

      {msg && (
        <div style={{ padding: "10px 14px", borderRadius: 10, background: msg.tipo === "ok" ? "#d1fae5" : "#fee2e2", color: msg.tipo === "ok" ? "#065f46" : "#991b1b", fontSize: 12, fontWeight: 600, lineHeight: 1.5 }}>
          {msg.texto}
        </div>
      )}

      <div style={{ background: "#faf9f8", borderRadius: 10, padding: "10px 12px", fontSize: 11, color: "#888", lineHeight: 1.6 }}>
        Item sem código sai na nota com o padrão definido aqui embaixo, na configuração fiscal.
      </div>
    </div>
  );
}

// ── CONFIGURAÇÃO DE IMPRESSORA BLUETOOTH ──────────────────────
function ImpressoraConfig() {
  const [status, setStatus] = useState(() => impressora.status());
  const [conectando, setConectando] = useState(false);
  const [imprimindo, setImprimindo] = useState(false);
  const [erro, setErro] = useState(null);
  const supported = impressora.isSupported();
  const temSalvo = impressora.temDispositivoSalvo();

  useEffect(() => {
    const unsub = impressora.onStatus(setStatus);
    return unsub;
  }, []);

  async function conectar() {
    setErro(null); setConectando(true);
    try {
      await impressora.conectar();
    } catch (e) {
      if (!String(e).includes("User cancelled")) setErro(e.message || "Erro ao conectar");
    }
    setConectando(false);
  }

  async function reconectar() {
    setErro(null); setConectando(true);
    const r = await impressora.reconectarAuto();
    if (r?.erro) setErro(r.erro);
    setConectando(false);
  }

  async function desconectar() {
    await impressora.desconectar();
  }

  async function esquecer() {
    if (!window.confirm("Esquecer essa impressora? Você precisará escolher novamente da próxima vez.")) return;
    await impressora.esquecer();
  }

  const [autoImprimir, setAutoImprimirState] = useState(() => localStorage.getItem("imperio_auto_imprimir_delivery") === "on");
  function setAutoImprimir(v) {
    setAutoImprimirState(v);
    localStorage.setItem("imperio_auto_imprimir_delivery", v ? "on" : "off");
  }

  // Estacao de impressao: este aparelho imprime o que os garcons mandarem
  const [estacao, setEstacaoState] = useState(() => estacaoLigada());
  function setEstacao(v) { if (ehCelular()) return; setEstacaoState(v); setEstacaoLigada(v); }
  const [fila, setFila] = useState({ pendentes: 0, erros: 0 });
  useEffect(() => {
    let vivo = true;
    async function ler() {
      try {
        const r = await authFetch(BACKEND_URL + "/impressao/status");
        if (r.ok && vivo) setFila(await r.json());
      } catch {}
    }
    ler();
    const t = setInterval(ler, 8000);
    return () => { vivo = false; clearInterval(t); };
  }, []);

  // Os que desistiram depois de 3 falhas voltam para a fila
  async function reenviarErrosFila() {
    try {
      const r = await authFetch(BACKEND_URL + "/impressao/erros/reenviar", { method: "POST" });
      if (r.status === 404) { setErro("O servidor ainda não tem esta função. Atualize o servidor (git pull na VPS)."); return; }
      if (r.ok) setFila(f => ({ pendentes: f.pendentes + f.erros, erros: 0 }));
    } catch {}
  }

  async function limparErrosFila() {
    try {
      await authFetch(BACKEND_URL + "/impressao/erros", { method: "DELETE" });
      setFila(f => ({ ...f, erros: 0 }));
    } catch {}
  }

  async function testar() {
    setErro(null); setImprimindo(true);
    try {
      await impressora.imprimirTeste();
    } catch (e) {
      setErro("Erro ao imprimir: " + e.message);
    }
    setImprimindo(false);
  }

  return (
    <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🖨️ Impressora Bluetooth</div>
      <div style={{ background: "#fef3c7", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#92400e" }}>
        ℹ️ Compatível com impressoras térmicas Bluetooth ESC/POS (Baihuo MY-7779 e similares). Use Chrome ou Edge.
      </div>

      {!supported && (
        <div style={{ padding: "12px", background: "#fee2e2", borderRadius: 10, border: "1px solid #ef4444", fontSize: 13, color: "#991b1b" }}>
          ❌ Seu navegador não suporta Bluetooth Web.<br />
          Use <strong>Chrome</strong> ou <strong>Edge</strong> no Android ou desktop. Safari/iOS não tem suporte.
        </div>
      )}

      {supported && ehCelular() && !impressora.emEmergencia() && (
        <div style={{ padding: "12px 14px", borderRadius: 12, background: "#eff6ff", border: "1.5px solid #93c5fd", color: "#1e3a8a", fontSize: 13, lineHeight: 1.4, marginBottom: 10 }}>
          📌 <strong>A impressora é do notebook do caixa.</strong> Neste celular os pedidos vão para a fila e saem lá.
          <br /><strong>Emergência:</strong> se o notebook não estiver conseguindo imprimir, desligue o Bluetooth dele e toque
          em "Conectar impressora" aqui. Este celular passa a imprimir tudo, inclusive os pedidos dos garçons,
          enquanto esta tela ficar aberta.
        </div>
      )}
      {supported && impressora.emEmergencia() && (
        <div style={{ padding: "12px 14px", borderRadius: 12, background: "#fef2f2", border: "1.5px solid #fca5a5", color: "#991b1b", fontSize: 13, lineHeight: 1.4, marginBottom: 10 }}>
          🚨 <strong>Este celular está imprimindo no lugar do notebook.</strong> Deixe o painel aberto nele e o celular
          perto da impressora. Para devolver a impressora ao notebook, toque em "Desconectar" aqui.
        </div>
      )}

      {supported && (
        <>
          <div style={{ padding: "14px", borderRadius: 12, background: status.conectada ? "#d1fae5" : status.reconectando ? "#fef3c7" : "#f5f5f5", border: `1.5px solid ${status.conectada ? "#10b981" : status.reconectando ? "#fbbf24" : "#e0e0e0"}` }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div style={{ fontSize: 28 }}>{status.conectada ? "✅" : status.reconectando ? "⏳" : "🔌"}</div>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 700, fontSize: 14, color: status.conectada ? "#065f46" : status.reconectando ? "#92400e" : "#555" }}>
                  {status.conectada ? "Impressora conectada" : status.reconectando ? "Reconectando..." : "Impressora desconectada"}
                </div>
                {status.nome && <div style={{ fontSize: 12, color: "#666", marginTop: 2 }}>📱 {status.nome}</div>}
                {!status.conectada && !status.reconectando && status.erro && (
                  <div style={{ fontSize: 11, color: "#b91c1c", marginTop: 4 }}>Último problema: {status.erro}</div>
                )}
                {!status.conectada && !status.reconectando && temSalvo && (
                  <div style={{ fontSize: 11, color: "#888", marginTop: 4 }}>💾 Tentamos reconectar automaticamente quando você abre o painel</div>
                )}
              </div>
            </div>
          </div>

          {!status.conectada ? (
            <div style={{ display: "flex", gap: 8 }}>
              {temSalvo && (
                <button onClick={reconectar} disabled={conectando || status.reconectando} style={{ flex: 1, background: "linear-gradient(135deg,#3b82f6,#1d4ed8)", color: "#fff", border: "none", borderRadius: 10, padding: "12px 0", fontWeight: 700, fontSize: 14, cursor: "pointer", opacity: (conectando || status.reconectando) ? 0.6 : 1 }}>
                  {status.reconectando ? "Reconectando..." : "🔄 Reconectar"}
                </button>
              )}
              <button onClick={conectar} disabled={conectando || status.reconectando} style={{ flex: 1, background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "12px 0", fontWeight: 700, fontSize: 14, cursor: "pointer", opacity: (conectando || status.reconectando) ? 0.6 : 1 }}>
                {conectando && !status.reconectando ? "Procurando..." : temSalvo ? "🔍 Outra impressora" : "🔍 Conectar impressora"}
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button onClick={testar} disabled={imprimindo} style={{ flex: 1, minWidth: 140, background: "linear-gradient(135deg,#10b981,#059669)", color: "#fff", border: "none", borderRadius: 10, padding: "12px 0", fontWeight: 700, fontSize: 14, cursor: "pointer", opacity: imprimindo ? 0.6 : 1 }}>
                {imprimindo ? "Imprimindo..." : "🖨️ Imprimir teste"}
              </button>
              <button onClick={desconectar} style={{ background: "#fee2e2", color: "#ef4444", border: "1px solid #fca5a5", borderRadius: 10, padding: "12px 16px", fontWeight: 600, fontSize: 14, cursor: "pointer" }}>
                Desconectar
              </button>
            </div>
          )}

          {temSalvo && !status.conectada && (
            <button onClick={esquecer} style={{ background: "transparent", color: "#888", border: "none", padding: "4px", fontSize: 12, cursor: "pointer", textDecoration: "underline" }}>
              Esquecer essa impressora
            </button>
          )}

          {erro && (
            <div style={{ padding: "10px 12px", background: "#fee2e2", borderRadius: 10, border: "1px solid #ef4444", fontSize: 12, color: "#991b1b" }}>
              ❌ {erro}
            </div>
          )}

          <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12, fontSize: 12, color: "#888", lineHeight: 1.6 }}>
            <strong style={{ color: "#333" }}>📌 Como usar:</strong><br />
            1. Ligue a impressora Bluetooth<br />
            2. Mantenha próximo ao dispositivo (até 5m)<br />
            3. Clique em "Conectar impressora" e escolha o dispositivo na lista<br />
            4. Quando conectada, a comanda da cozinha vai direto pra impressora<br /><br />
            <strong style={{ color: "#333" }}>🔄 Reconexão automática:</strong> depois da primeira conexão, sempre que você abrir o painel o sistema tenta reconectar sozinho (se a impressora estiver ligada e por perto).
          </div>

          <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12 }}>
            <Toggle value={autoImprimir} onChange={setAutoImprimir} label="🛵 Imprimir pedidos delivery automaticamente" sub="Quando chegar pedido novo via WhatsApp, imprime imediatamente" />
          </div>

          {/* Estação de impressão (no celular não se escolhe: só em emergência) */}
          <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12, display: ehCelular() ? "none" : "block" }}>
            <Toggle value={estacao} onChange={setEstacao}
              label="🖨️ Este aparelho é a estação de impressão"
              sub="Imprime aqui os tickets que os garçons mandarem dos celulares deles" />

            {estacao && (
              <div style={{ marginTop: 10, background: fila.erros > 0 ? "#fee2e2" : "#eff6ff", border: `1px solid ${fila.erros > 0 ? "#fca5a5" : "#bfdbfe"}`, borderRadius: 10, padding: "10px 12px", fontSize: 12, color: fila.erros > 0 ? "#991b1b" : "#1d4ed8", lineHeight: 1.6 }}>
                {status.conectada
                  ? <><strong>Estação ativa.</strong> Puxando a fila a cada 4 segundos.</>
                  : <><strong>Impressora desconectada.</strong> A fila só sai quando ela reconectar.</>}
                <br />
                Na fila agora: <strong>{fila.pendentes}</strong>
                {fila.erros > 0 && (
                  <> · <strong>{fila.erros} com erro</strong>{" "}
                    <button onClick={reenviarErrosFila} style={{ background: "none", border: "none", color: "#991b1b", textDecoration: "underline", fontSize: 12, cursor: "pointer", padding: 0, fontWeight: 700 }}>imprimir de novo</button>
                    {" · "}
                    <button onClick={limparErrosFila} style={{ background: "none", border: "none", color: "#991b1b", textDecoration: "underline", fontSize: 12, cursor: "pointer", padding: 0 }}>limpar</button>
                  </>
                )}
              </div>
            )}

            {!estacao && (
              <div style={{ marginTop: 10, background: "#faf9f8", borderRadius: 10, padding: "10px 12px", fontSize: 11.5, color: "#888", lineHeight: 1.6 }}>
                A impressora térmica aceita <strong>um aparelho por vez</strong>. Deixe isto ligado só no
                aparelho do caixa, que fica com a impressora. Os celulares dos garçons mandam o ticket
                pela rede e ele sai aqui.
              </div>
            )}
          </div>

          <div style={{ background: "#fef3c7", borderRadius: 10, padding: "12px", fontSize: 12, color: "#92400e", lineHeight: 1.6 }}>
            <strong>⚠️ Pra manter a conexão durante o expediente:</strong><br /><br />
            1. <strong>Instale como app</strong>: no Chrome → menu (⋮) → "Adicionar à tela inicial". Vira um ícone igual app nativo, conexão fica mais estável.<br /><br />
            2. <strong>Não feche</strong> o painel/Chrome durante o expediente.<br /><br />
            3. <strong>Mantenha o celular plugado</strong> no carregador (a tela acende sozinha quando você usa).<br /><br />
            4. Se a conexão cair, o painel <strong>tenta reconectar sozinho</strong>. Os tickets ficam guardados na fila e saem quando ela voltar.<br /><br />
            5. <strong>No computador (Windows)</strong>: Gerenciador de Dispositivos → Bluetooth → clique duas vezes no adaptador → aba "Gerenciamento de Energia" → desmarque "Permitir que o computador desligue este dispositivo para economizar energia". Isso evita boa parte das quedas.
          </div>
        </>
      )}
    </div>
  );
}

// ── CONFIGURAÇÃO DE NOTIFICAÇÕES ──────────────────────────────
function NotificacoesConfig() {
  const [somAtivo, setSomAtivo] = useState(() => localStorage.getItem("imperio_som_pedido") !== "off");
  const [notifPush, setNotifPush] = useState(() => localStorage.getItem("imperio_notif_push") !== "off");
  const [permNotif, setPermNotif] = useState(typeof Notification !== "undefined" ? Notification.permission : "denied");

  function toggleSom(v) {
    setSomAtivo(v);
    localStorage.setItem("imperio_som_pedido", v ? "on" : "off");
  }

  function toggleNotif(v) {
    setNotifPush(v);
    localStorage.setItem("imperio_notif_push", v ? "on" : "off");
  }

  async function pedirPermissao() {
    if (!("Notification" in window)) {
      alert("Seu navegador não suporta notificações.");
      return;
    }
    const p = await Notification.requestPermission();
    setPermNotif(p);
    if (p === "granted") {
      new Notification("🔔 Notificações ativadas!", { body: "Você será avisado quando chegar pedido novo.", icon: "/icon-192.png" });
    }
  }

  function testarSom() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const tocarNota = (freq, start, dur, vol = 0.35) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.frequency.setValueAtTime(freq, ctx.currentTime + start);
        gain.gain.setValueAtTime(vol, ctx.currentTime + start);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + dur);
        osc.start(ctx.currentTime + start);
        osc.stop(ctx.currentTime + start + dur);
      };
      for (let i = 0; i < 3; i++) {
        const offset = i * 0.6;
        tocarNota(880, offset, 0.25);
        tocarNota(660, offset + 0.25, 0.35);
      }
    } catch (e) {}
  }

  return (
    <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🔔 Notificações de pedido</div>
      <div style={{ background: "#fef3c7", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#92400e" }}>
        ℹ️ Configure como você quer ser avisado quando chegar pedido novo pelo WhatsApp.
      </div>

      <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12 }}>
        <Toggle value={somAtivo} onChange={toggleSom} label="🔊 Som de campainha" sub="Toca um som ao chegar pedido novo" />
        {somAtivo && (
          <button onClick={testarSom} style={{ marginTop: 8, background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe", borderRadius: 8, padding: "8px 14px", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
            🔉 Testar som
          </button>
        )}
      </div>

      <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12 }}>
        <Toggle value={notifPush} onChange={toggleNotif} label="📲 Notificação push do navegador" sub="Mostra alerta mesmo se a aba estiver em segundo plano" />
        {permNotif === "default" && notifPush && (
          <div style={{ marginTop: 10, padding: "12px", background: "#fef3c7", borderRadius: 10, border: "1px solid #fbbf24" }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "#92400e", marginBottom: 8 }}>⚠️ Permissão necessária</div>
            <button onClick={pedirPermissao} style={{ background: "#7b1a0a", color: "#fff", border: "none", borderRadius: 8, padding: "8px 14px", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
              Permitir notificações
            </button>
          </div>
        )}
        {permNotif === "denied" && notifPush && (
          <div style={{ marginTop: 10, padding: "12px", background: "#fee2e2", borderRadius: 10, border: "1px solid #ef4444", fontSize: 12, color: "#991b1b" }}>
            ❌ Notificações bloqueadas. Vá nas configurações do navegador para permitir.
          </div>
        )}
        {permNotif === "granted" && notifPush && (
          <div style={{ marginTop: 10, padding: "10px 12px", background: "#d1fae5", borderRadius: 10, fontSize: 12, color: "#065f46", fontWeight: 600 }}>
            ✅ Notificações ativas
          </div>
        )}
      </div>

      <div style={{ borderTop: "1px solid #f0f0f0", paddingTop: 12, fontSize: 12, color: "#888", lineHeight: 1.5 }}>
        💡 <strong>Dica:</strong> Em celulares, "Adicione à tela inicial" pelo navegador para receber notificações mesmo com o app fechado.
      </div>
    </div>
  );
}

// ── COMPONENTE TROCA DE PIN ───────────────────────────────────
function PinManager() {
  const [editando, setEditando] = useState(null); // "dono" | "garcom"
  const [novo, setNovo] = useState("");
  const [confirma, setConfirma] = useState("");
  const [msg, setMsg] = useState(null);
  const [saving, setSaving] = useState(false);

  // Dois logins, so. O adm e a mesma pessoa do caixa; o do salao e
  // compartilhado por toda a equipe de garcons.
  const perfis = [
    { key: "dono",   icon: "👑",   label: "Administrador", desc: "Painel completo, fecha contas, desconto e gorjeta" },
    { key: "garcom", icon: "🧑‍🍳", label: "Salão",         desc: "Lança pedido e manda para a cozinha" },
  ];

  async function salvar() {
    if (novo.length !== 4 || !/^\d{4}$/.test(novo)) { setMsg({ tipo: "erro", texto: "PIN deve ter 4 números." }); return; }
    if (novo !== confirma) { setMsg({ tipo: "erro", texto: "PINs não conferem." }); return; }
    setSaving(true);
    try {
      const res = await authFetch(BACKEND_URL + "/auth/pins", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [editando]: novo }),
      });
      if (!res.ok) {
        const data = await res.json();
        setMsg({ tipo: "erro", texto: data.erro || "Erro ao salvar PIN." });
        setSaving(false);
        return;
      }
      setEditando(null); setNovo(""); setConfirma("");
      setMsg({ tipo: "ok", texto: `PIN do ${perfis.find(p=>p.key===editando)?.label} alterado!` });
      setTimeout(() => setMsg(null), 3000);
    } catch {
      setMsg({ tipo: "erro", texto: "Erro de conexão." });
    }
    setSaving(false);
  }

  const inp = { width: "100%", padding: "10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 22, color: "#333", outline: "none", boxSizing: "border-box", letterSpacing: 10, textAlign: "center" };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {perfis.map(p => (
        <div key={p.key} style={{ border: "1.5px solid " + (editando === p.key ? "#7b1a0a" : "#f0f0f0"), borderRadius: 12, padding: "12px 14px", background: editando === p.key ? "#fef0ed" : "#fafafa" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>{p.icon} {p.label}</div>
              <div style={{ fontSize: 11, color: "#888", marginTop: 2 }}>{p.desc}</div>
            </div>
            <button onClick={() => { setEditando(editando === p.key ? null : p.key); setNovo(""); setConfirma(""); setMsg(null); }}
              style={{ background: editando === p.key ? "#fee2e2" : "#f0f0f0", color: editando === p.key ? "#ef4444" : "#555", border: "none", borderRadius: 8, padding: "6px 12px", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>
              {editando === p.key ? "Cancelar" : "✏️ Alterar"}
            </button>
          </div>
          {editando === p.key && (
            <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", gap: 8 }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 11, color: "#888", marginBottom: 4 }}>Novo PIN</div>
                  <input type="password" inputMode="numeric" maxLength={4} value={novo} onChange={e => setNovo(e.target.value.replace(/\D/g,"").slice(0,4))} placeholder="••••" style={inp} />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 11, color: "#888", marginBottom: 4 }}>Confirmar</div>
                  <input type="password" inputMode="numeric" maxLength={4} value={confirma} onChange={e => setConfirma(e.target.value.replace(/\D/g,"").slice(0,4))} placeholder="••••" style={inp} />
                </div>
              </div>
              <button onClick={salvar} disabled={saving} style={{ background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: saving ? "not-allowed" : "pointer", opacity: saving ? 0.7 : 1 }}>
                {saving ? "Salvando..." : `Salvar PIN do ${p.label}`}
              </button>
            </div>
          )}
        </div>
      ))}
      {msg && (
        <div style={{ padding: "10px 14px", borderRadius: 10, background: msg.tipo === "ok" ? "#d1fae5" : "#fee2e2", color: msg.tipo === "ok" ? "#065f46" : "#991b1b", fontSize: 13, fontWeight: 600 }}>
          {msg.texto}
        </div>
      )}
    </div>
  );
}

// ── GERENCIAR GARÇONS ─────────────────────────────────────────
function GarcomManager({ garcons, onReload }) {
  const [novoForm, setNovoForm] = useState(false);
  const [novo, setNovo] = useState({ nome: "", pin: "" });
  const [editando, setEditando] = useState(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const inp = { width: "100%", padding: "9px 11px", border: "1.5px solid #e0e0e0", borderRadius: 9, fontSize: 14, color: "#333", outline: "none", boxSizing: "border-box" };

  function showMsg(texto, tipo = "ok") { setMsg({ texto, tipo }); setTimeout(() => setMsg(null), 3000); }

  async function criarGarcom() {
    if (!novo.nome.trim() || !novo.pin) return showMsg("Preencha nome e PIN.", "erro");
    setSaving(true);
    try {
      const res = await authFetch(BACKEND_URL + "/garcons", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nome: novo.nome.trim(), pin: novo.pin }),
      });
      const data = await res.json();
      if (!res.ok) return showMsg(data.erro || "Erro ao criar.", "erro");
      showMsg(`✅ ${novo.nome} cadastrado com sucesso!`);
      setNovo({ nome: "", pin: "" });
      setNovoForm(false);
      onReload();
    } catch { showMsg("Erro de conexão.", "erro"); }
    setSaving(false);
  }

  async function salvarEdicao() {
    setSaving(true);
    const body = { nome: editando.nome };
    if (editando.novoPin) body.pin = editando.novoPin;
    try {
      const res = await authFetch(BACKEND_URL + "/garcons/" + editando._id, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) return showMsg(data.erro || "Erro ao salvar.", "erro");
      showMsg("✅ Alterações salvas!");
      setEditando(null);
      onReload();
    } catch { showMsg("Erro de conexão.", "erro"); }
    setSaving(false);
  }

  async function toggleAtivo(g) {
    try {
      await authFetch(BACKEND_URL + "/garcons/" + g._id, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ativo: !g.ativo }),
      });
      onReload();
    } catch {}
  }

  async function deletarGarcom(g) {
    if (!window.confirm(`Remover ${g.nome}? Esta ação não pode ser desfeita.`)) return;
    try {
      await authFetch(BACKEND_URL + "/garcons/" + g._id, { method: "DELETE" });
      showMsg(`${g.nome} removido.`, "ok");
      onReload();
    } catch { showMsg("Erro ao remover.", "erro"); }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ background: "#fef3c7", borderRadius: 10, padding: "10px 14px", fontSize: 12, color: "#92400e" }}>
        ℹ️ Cada garçom tem um PIN único de 4 dígitos. Ao fazer login, todas as mesas abertas já saem com o nome dele.
      </div>

      {/* Métricas */}
      <div style={{ display: "flex", gap: 8 }}>
        <Metrica icon="🧑‍🍳" label="Garçons ativos" valor={garcons.filter(g => g.ativo).length} cor="#7b1a0a" />
        <Metrica icon="😴" label="Inativos" valor={garcons.filter(g => !g.ativo).length} cor="#aaa" />
      </div>

      <button onClick={() => setNovoForm(true)} style={{ background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 12, padding: "12px 0", fontWeight: 700, fontSize: 14, cursor: "pointer" }}>
        + Cadastrar novo garçom
      </button>

      {novoForm && (
        <div style={{ background: "#fff", borderRadius: 14, padding: 16, border: "1.5px solid #7b1a0a", boxShadow: "0 2px 12px rgba(0,0,0,0.1)" }}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12 }}>🧑‍🍳 Novo garçom</div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <div style={{ flex: 2 }}>
              <div style={{ fontSize: 11, color: "#888", marginBottom: 4 }}>Nome *</div>
              <input value={novo.nome} onChange={e => setNovo(p => ({ ...p, nome: e.target.value }))} placeholder="Ex: João Silva" style={inp} />
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, color: "#888", marginBottom: 4 }}>PIN (4 dígitos) *</div>
              <input type="password" inputMode="numeric" maxLength={4} value={novo.pin} onChange={e => setNovo(p => ({ ...p, pin: e.target.value.replace(/\D/g,"").slice(0,4) }))} placeholder="••••" style={{ ...inp, letterSpacing: 6, textAlign: "center" }} />
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={criarGarcom} disabled={saving} style={{ flex: 1, background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
              {saving ? "Salvando..." : "✅ Cadastrar"}
            </button>
            <button onClick={() => { setNovoForm(false); setNovo({ nome: "", pin: "" }); }} style={{ background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "10px 16px", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
          </div>
        </div>
      )}

      {/* Lista */}
      {garcons.length === 0 ? (
        <div style={{ textAlign: "center", padding: "24px 16px", color: "#888", fontSize: 14 }}>
          <div style={{ fontSize: 36, marginBottom: 8 }}>🧑‍🍳</div>
          <div style={{ fontWeight: 700, color: "#555" }}>Nenhum garçom cadastrado</div>
          <div style={{ fontSize: 12, color: "#999", marginTop: 8, lineHeight: 1.6, maxWidth: 300, margin: "8px auto 0" }}>
            Enquanto não houver garçom cadastrado aqui, <strong>o login de garçom não funciona</strong> —
            a tela de PIN só aceita os códigos do dono e do caixa. Cadastre cada garçom com um PIN
            próprio de 4 dígitos.
          </div>
        </div>
      ) : garcons.map(g => (
        <div key={g._id} style={{ background: "#fff", borderRadius: 14, padding: 14, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", opacity: g.ativo ? 1 : 0.55 }}>
          {editando?._id === g._id ? (
            <div>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#7b1a0a", marginBottom: 10 }}>✏️ Editando: {g.nome}</div>
              <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                <div style={{ flex: 2 }}>
                  <div style={{ fontSize: 11, color: "#888", marginBottom: 4 }}>Nome</div>
                  <input value={editando.nome} onChange={e => setEditando(p => ({ ...p, nome: e.target.value }))} style={inp} />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 11, color: "#888", marginBottom: 4 }}>Novo PIN (opcional)</div>
                  <input type="password" inputMode="numeric" maxLength={4} value={editando.novoPin || ""} onChange={e => setEditando(p => ({ ...p, novoPin: e.target.value.replace(/\D/g,"").slice(0,4) }))} placeholder="••••" style={{ ...inp, letterSpacing: 6, textAlign: "center" }} />
                </div>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={salvarEdicao} disabled={saving} style={{ flex: 1, background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "9px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>{saving ? "Salvando..." : "💾 Salvar"}</button>
                <button onClick={() => setEditando(null)} style={{ background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "9px 14px", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ width: 42, height: 42, borderRadius: "50%", background: corAvatar(g.nome), display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 16, flexShrink: 0 }}>
                {iniciais(g.nome)}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 700, fontSize: 14 }}>{g.nome}</div>
                <div style={{ fontSize: 11, color: "#888", marginTop: 2 }}>
                  PIN: ••••  ·  <span style={{ color: g.ativo ? "#10b981" : "#ef4444", fontWeight: 600 }}>{g.ativo ? "Ativo" : "Inativo"}</span>
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <button onClick={() => setEditando({ ...g, novoPin: "" })} style={{ background: "#dbeafe", border: "none", borderRadius: 8, padding: "6px 8px", cursor: "pointer", fontSize: 14 }}>✏️</button>
                <button onClick={() => toggleAtivo(g)} title={g.ativo ? "Desativar" : "Ativar"} style={{ background: g.ativo ? "#fee2e2" : "#d1fae5", border: "none", borderRadius: 8, padding: "6px 8px", cursor: "pointer", fontSize: 14 }}>{g.ativo ? "🔒" : "✅"}</button>
                <button onClick={() => deletarGarcom(g)} style={{ background: "#fee2e2", border: "none", borderRadius: 8, padding: "6px 8px", cursor: "pointer", fontSize: 14 }}>🗑️</button>
              </div>
            </div>
          )}
        </div>
      ))}

      {msg && (
        <div style={{ padding: "10px 14px", borderRadius: 10, background: msg.tipo === "ok" ? "#d1fae5" : "#fee2e2", color: msg.tipo === "ok" ? "#065f46" : "#991b1b", fontSize: 13, fontWeight: 600 }}>
          {msg.texto}
        </div>
      )}
    </div>
  );
}

// ── FORMADOR DE PREÇO ─────────────────────────────────────────
// Helpers de moeda — escopo global para uso em múltiplos componentes
function mascaraMoeda(val) {
  const nums = String(val).replace(/\D/g,"");
  if(!nums) return "";
  const n = parseInt(nums,10) / 100;
  return "R$ " + n.toLocaleString("pt-BR",{minimumFractionDigits:2,maximumFractionDigits:2});
}
// Lê dinheiro vindo de qualquer lugar: número do banco (3.88), campo com
// máscara ("R$ 1.234,56") ou digitado solto ("9.00", "9,5"). Antes o ponto
// era sempre tratado como milhar: 3.88 virava 388 e "9.00" virava 900.
function parseMoedaGlobal(str) {
  if (typeof str === "number") return Number.isFinite(str) ? str : 0;
  const s = String(str ?? "").replace(/R\$\s?/g, "").trim();
  if (!s) return 0;
  if (s.includes(",")) return parseFloat(s.replace(/\./g, "").replace(",", ".")) || 0;   // 1.234,56
  if (/^\d+\.\d{1,2}$/.test(s)) return parseFloat(s) || 0;                               // 3.88 / 9.00 (decimal)
  return parseFloat(s.replace(/\./g, "")) || 0;                                           // 1.234 (milhar) / 9
}
// Campo de dinheiro com máscara automática: digita "15000" e vê "R$ 150,00".
// Mesma máscara do troco e do estoque, para a dona não ter de pensar na vírgula.
function InputDinheiro({ value, onChange, style, inputRef, ...rest }) {
  return <input ref={inputRef} value={value} onChange={e => onChange(mascaraMoeda(e.target.value))} placeholder="R$ 0,00" inputMode="numeric" style={style} {...rest} />;
}
const moedaDeNumero = (n) => (n == null || n === "" ? "" : mascaraMoeda(String(Math.round(Number(n) * 100))));
// Quantidade de estoque segura para mostrar: nunca "null", "NaN" ou "Infinity"
// Arredonda em 3 casas: somas de 0,4 L de chopp mostravam "21.200000000000006 L"
const qtdNum = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 1000) / 1000 : 0);
// Quantidade para mostrar, no formato brasileiro ("21,2")
const qtdBR = (v) => String(qtdNum(v)).replace(".", ",");
// Porcentagem digitada com vírgula ("33,5") ou ponto -> número. parseFloat
// sozinho parava na vírgula e "33,5" virava 33.
const parsePct = (s) => { const n = parseFloat(String(s ?? "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };
// Margem é sobre o PREÇO; markup é sobre o CUSTO ("X% em cima do custo").
// Markup 100% = vender pelo dobro = margem 50% (a equipe confundia os dois,
// 23/10/2026). A meta continua guardada como margem; o markup é só a outra forma de ver.
const markupDeMargem = (m) => (m > 0 && m < 100 ? (m / (100 - m)) * 100 : null);
const margemDeMarkup = (mk) => (mk > 0 ? (mk / (100 + mk)) * 100 : null);
const pctBR = (v, casas = 1) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : (Math.round(v * 10 ** casas) / 10 ** casas).toFixed(casas).replace(".", ",") + "%");
const lerMetaEm = () => { try { return localStorage.getItem("imperio_meta_em") === "markup" ? "markup" : "margem"; } catch { return "margem"; } };
const pctTexto = (v) => (v === null || v === undefined || v === "" ? "" : String(v).replace(".", ","));
// Quantidade digitada com vírgula ou ponto ("0,4", "2.5") -> número (NaN se vazio/inválido)
const lerDecimal = (s) => parseFloat(String(s ?? "").trim().replace(",", "."));

function FormadorPreco({ custo, margem, precoVenda, consumoPorVenda, onChange, cardapioNomes = [], cardapio = [], backendUrl = "" }) {
  const [modoPreco, setModoPreco] = useState("sugerido"); // "sugerido" | "manual"
  const [precoManual, setPrecoManual] = useState("");
  const [aplicando, setAplicando] = useState(false);
  const [aplicadoMsg, setAplicadoMsg] = useState(null);
  // Meta digitada como margem (sobre o preço) ou markup (em cima do custo).
  // Guardada sempre como margem; a escolha fica neste aparelho.
  const [metaEm, setMetaEm] = useState(lerMetaEm);
  const [mkTxt, setMkTxt] = useState("");
  const [editandoMk, setEditandoMk] = useState(false);
  const trocarMetaEm = (v) => { setMetaEm(v); try { localStorage.setItem("imperio_meta_em", v); } catch {} };

  function parseMoeda(str) { return parseMoedaGlobal(str); }
  function handleMascara(campo, val) {
    const nums = val.replace(/\D/g,"");
    onChange(campo, nums ? mascaraMoeda(nums) : "");
  }
  // O detalhe do item manda o custo como número do banco (3.88); o campo
  // mostra sempre com a máscara ("R$ 3,88") e nunca o número cru.
  const custoTxt = typeof custo === "number" ? (custo > 0 ? moedaDeNumero(custo) : "") : (custo || "");
  const precoVendaTxt = typeof precoVenda === "number" ? (precoVenda > 0 ? moedaDeNumero(precoVenda) : "") : (precoVenda || "");

  const c   = parseMoeda(custo);
  const m   = parsePct(margem);
  const pv  = parseMoeda(precoVenda);
  const cpv = parseFloat(consumoPorVenda) || 1;

  const custoVenda    = c * cpv;
  // A margem é a parte do preço que é lucro: só faz sentido entre 1% e 99%.
  // Com 100% a conta dividia por zero e a tela mostrava "R$ Infinity".
  const margemValida  = m > 0 && m < 100;
  // Sugestão redonda: sobe para o próximo R$ 0,50, que é o passo dos preços
  // do cardápio. R$ 15,04 virava "15.04" na tela e ninguém cobra isso; subindo
  // (nunca descendo) a margem pedida continua garantida.
  const precoSugeridoExato = custoVenda > 0 && margemValida ? custoVenda / (1 - m / 100) : 0;
  const precoSugerido = precoSugeridoExato > 0 ? Math.ceil(precoSugeridoExato * 2 - 1e-9) / 2 : 0;
  const precoFinal    = modoPreco === "manual" ? parseMoeda(precoManual) : precoSugerido;
  const pct1 = (v) => (Number(v) || 0).toFixed(1).replace(".", ",") + "%";
  const margemReal    = pv > 0 && custoVenda > 0 ? ((pv - custoVenda) / pv) * 100 : null;
  const markupReal    = pv > 0 && custoVenda > 0 ? ((pv - custoVenda) / custoVenda) * 100 : null;
  const markupMeta    = markupDeMargem(m);
  // Campo de markup: mostra o que a pessoa digitou enquanto digita; fora disso, a conversão da meta
  const mkDaMeta = markupMeta !== null ? String(Math.round(markupMeta * 10) / 10).replace(".", ",") : "";
  useEffect(() => { if (!editandoMk) setMkTxt(mkDaMeta); }, [mkDaMeta, editandoMk, metaEm]);
  const margemFinal   = precoFinal > 0 && custoVenda > 0 ? ((precoFinal - custoVenda) / precoFinal) * 100 : null;
  const lucroPorVenda = pv > 0 ? pv - custoVenda : 0;

  let status = null;
  if (margemReal !== null && m > 0) {
    if (margemReal >= m)             status = "ok";
    else if (margemReal >= m * 0.8)  status = "atencao";
    else                             status = "alerta";
  }
  const corStatus = { ok:"#10b981", atencao:"#f59e0b", alerta:"#ef4444" };
  const bgStatus  = { ok:"#d1fae5", atencao:"#fef3c7", alerta:"#fee2e2" };
  const txtStatus = { ok:"#065f46", atencao:"#92400e", alerta:"#991b1b" };
  const icnStatus = { ok:"✅", atencao:"⚠️", alerta:"🚨" };
  const msgStatus = {
    ok:      `Margem real ${pct1(margemReal)} (markup ${pctBR(markupReal)}) — acima da meta!`,
    atencao: `Margem real ${pct1(margemReal)} (markup ${pctBR(markupReal)}) — próximo do limite.`,
    alerta:  `Margem real ${pct1(margemReal)} (markup ${pctBR(markupReal)}) — abaixo da meta de ${pctTexto(m)}% (markup ${pctBR(markupMeta)})!`,
  };

  // Aplica preço ao cardápio via API
  async function aplicarAoCardapio() {
    if (!precoFinal || precoFinal <= 0) return;
    const nomes = Array.isArray(cardapioNomes)
      ? cardapioNomes
      : (cardapioNomes||"").split(",").map(s=>s.trim()).filter(Boolean);
    if (!nomes.length || !backendUrl) return;
    setAplicando(true);
    try {
      let sucessos = 0;
      for (const nome of nomes) {
        const item = cardapio.find(i=>i.nome===nome);
        if (!item) continue;
        const r = await authFetch(`${backendUrl}/cardapio/${item.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...item, preco: parseFloat(precoFinal.toFixed(2)) }),
        });
        if (r.ok) { sucessos++; onChange("precoVendaAtual", mascaraMoeda(String(Math.round(precoFinal * 100)))); }
      }
      setAplicadoMsg(sucessos > 0
        ? { tipo:"ok", txt:`✅ Preço ${fmtBR(precoFinal)} aplicado ao cardápio!` }
        : { tipo:"erro", txt:"❌ Nenhum item do cardápio atualizado." }
      );
    } catch { setAplicadoMsg({ tipo:"erro", txt:"❌ Erro ao atualizar cardápio." }); }
    setTimeout(()=>setAplicadoMsg(null), 4000);
    setAplicando(false);
  }

  const inpBase = { width:"100%", padding:"8px 10px", border:"1.5px solid #e0e0e0", borderRadius:8, fontSize:13, color:"#333", outline:"none", boxSizing:"border-box", background:"#fff" };

  return (
    <div style={{background:"#f8f7f5",borderRadius:12,padding:14,display:"flex",flexDirection:"column",gap:10}}>
      <div style={{fontSize:12,fontWeight:700,color:"#555"}}>💰 Formador de Preço</div>

      {/* Entradas */}
      <div style={{display:"flex",flexDirection:"column",gap:8}}>
        <div style={{display:"flex",gap:8}}>
          <div style={{flex:1}}>
            <div style={{fontSize:11,color:"#888",marginBottom:3}}>Custo (R$/un)</div>
            <input type="text" inputMode="numeric"
              value={custoTxt}
              onChange={e=>handleMascara("custoPorUnidade", e.target.value)}
              placeholder="R$ 0,00" style={inpBase}/>
          </div>
          <div style={{width:96}}>
            <div style={{fontSize:11,color:"#888",marginBottom:3}}>{metaEm === "markup" ? "Markup (%)" : "Margem (%)"}</div>
            {metaEm === "markup" ? (
              <input type="text" inputMode="decimal" value={mkTxt}
                onFocus={()=>setEditandoMk(true)} onBlur={()=>setEditandoMk(false)}
                onChange={e=>{
                  // Markup: até 4 inteiros e 2 decimais (ex.: 100 = o dobro do custo)
                  const mm = e.target.value.replace(/[^\d.,]/g,"").replace(".", ",").match(/^(\d{0,4})(,\d{0,2})?/);
                  const v = mm ? mm[1] + (mm[2] || "") : "";
                  setMkTxt(v);
                  const mg = margemDeMarkup(parsePct(v));
                  onChange("margemDesejada", mg ? String(Math.round(mg * 100) / 100).replace(".", ",") : "");
                }}
                placeholder="100" style={{...inpBase,textAlign:"center"}}/>
            ) : (
              <input type="text" inputMode="decimal" value={pctTexto(margem)}
                onChange={e=>{
                  // Aceita "33,5" ou "33.5": até 2 inteiros e 2 decimais, máximo 99
                  const mm = e.target.value.replace(/[^\d.,]/g,"").replace(".", ",").match(/^(\d{0,2})(,\d{0,2})?/);
                  let v = mm ? mm[1] + (mm[2] || "") : "";
                  if (parsePct(v) > 99) v = "99";
                  onChange("margemDesejada", v);
                }}
                placeholder="60" style={{...inpBase,textAlign:"center",borderColor:m>=100?"#ef4444":"#e0e0e0"}}/>
            )}
            {m > 0 && m < 100 && <div style={{fontSize:10,color:"#888",marginTop:2,textAlign:"center"}}>{metaEm === "markup" ? `= margem ${pctBR(m)}` : `= markup ${pctBR(markupMeta)}`}</div>}
          </div>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
          <span style={{fontSize:11,color:"#888"}}>Meta em:</span>
          {[["margem","Margem (sobre o preço)"],["markup","Markup (em cima do custo)"]].map(([k,l])=>(
            <button key={k} onClick={()=>trocarMetaEm(k)} style={{padding:"4px 10px",borderRadius:16,border:`1.5px solid ${metaEm===k?"#7b1a0a":"#e0e0e0"}`,background:metaEm===k?"#fef0ed":"#fff",color:metaEm===k?"#7b1a0a":"#666",fontWeight:metaEm===k?700:500,fontSize:11,cursor:"pointer"}}>{l}</button>
          ))}
        </div>
        <div>
          <div style={{fontSize:11,color:"#888",marginBottom:3}}>Preço atual (R$)</div>
          <input type="text" inputMode="numeric"
            value={precoVendaTxt}
            onChange={e=>handleMascara("precoVendaAtual", e.target.value)}
            placeholder="Preenchido ao selecionar do cardápio" style={inpBase}/>
        </div>
      </div>

      {m >= 100 && metaEm === "margem" && (
        <div style={{background:"#fee2e2",border:"1.5px solid #fca5a5",borderRadius:8,padding:"8px 12px",fontSize:11.5,color:"#991b1b",lineHeight:1.5}}>
          A margem é a parte do preço que fica de lucro, então vai de 1% a 99%. Para vender pelo <strong>dobro</strong> do custo, use <strong>50%</strong>; pelo triplo, 67%.
        </div>
      )}

      {/* Custo acima do preço: quase sempre custo digitado errado (5,68 que virou 568) */}
      {(() => {
        const nomes = Array.isArray(cardapioNomes) ? cardapioNomes : String(cardapioNomes || "").split(",").map(x => x.trim()).filter(Boolean);
        const precoRef = pv > 0 ? pv : (cardapio.find(i => nomes.includes(i.nome))?.preco || 0);
        return c > 0 && precoRef > 0 && custoVenda >= precoRef ? (
          <div style={{background:"#fee2e2",border:"1.5px solid #fca5a5",borderRadius:8,padding:"8px 12px",fontSize:11.5,color:"#991b1b",lineHeight:1.5}}>
            🚨 O custo por venda (<strong>{fmtBR(custoVenda)}</strong>) está maior que o preço de venda (<strong>{fmtBR(precoRef)}</strong>). Confira se o custo foi digitado certo: ele também entra no consumo dos donos.
          </div>
        ) : null;
      })()}

      {/* Resultados calculados */}
      {c > 0 && (
        <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
          <div style={{flex:1,background:"#fff",borderRadius:8,padding:"8px 10px",minWidth:90}}>
            <div style={{fontSize:10,color:"#888"}}>Custo por venda</div>
            <div style={{fontWeight:700,fontSize:13,color:"#1a1a1a",marginTop:2}}>{fmtBR(custoVenda)}</div>
          </div>
          {precoSugerido > 0 && (
            <div style={{flex:1,background:"#fff",borderRadius:8,padding:"8px 10px",minWidth:90}}>
              <div style={{fontSize:10,color:"#888"}}>Preço sugerido</div>
              <div style={{fontWeight:700,fontSize:13,color:"#7b1a0a",marginTop:2}}>{fmtBR(precoSugerido)}</div>
              {Math.abs(precoSugerido - precoSugeridoExato) > 0.004 && <div style={{fontSize:9.5,color:"#aaa",marginTop:1}}>exato {fmtBR(precoSugeridoExato)}</div>}
            </div>
          )}
          {pv > 0 && (
            <div style={{flex:1,background:"#fff",borderRadius:8,padding:"8px 10px",minWidth:90}}>
              <div style={{fontSize:10,color:"#888"}}>Lucro por venda</div>
              <div style={{fontWeight:700,fontSize:13,color:lucroPorVenda>=0?"#10b981":"#ef4444",marginTop:2}}>{fmtBR(lucroPorVenda)}</div>
              {margemReal !== null && <div style={{fontSize:9.5,color:"#888",marginTop:1}}>margem {pctBR(margemReal)} · markup {pctBR(markupReal)}</div>}
            </div>
          )}
        </div>
      )}

      {/* Semáforo */}
      {status && (
        <div style={{background:bgStatus[status],border:`1.5px solid ${corStatus[status]}`,borderRadius:8,padding:"8px 12px",display:"flex",alignItems:"center",gap:8}}>
          <span style={{fontSize:16}}>{icnStatus[status]}</span>
          <div style={{flex:1}}>
            <div style={{fontWeight:700,fontSize:12,color:txtStatus[status]}}>{msgStatus[status]}</div>
            {status==="alerta"&&precoSugerido>0&&(
              <div style={{fontSize:11,color:txtStatus[status],marginTop:2}}>
                Preço mínimo para atingir a meta: <strong>{fmtBR(precoSugerido)}</strong>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Aplicar ao cardápio */}
      {c > 0 && backendUrl && (
        <div style={{background:"#fff",borderRadius:10,padding:12,border:"1.5px solid #e0e0e0"}}>
          <div style={{fontSize:12,fontWeight:700,color:"#333",marginBottom:10}}>📤 Aplicar preço ao cardápio</div>

          {/* Modo de preço */}
          <div style={{display:"flex",gap:6,marginBottom:10}}>
            <button onClick={()=>setModoPreco("sugerido")} style={{flex:1,padding:"7px 0",borderRadius:8,border:"none",cursor:"pointer",fontSize:12,fontWeight:modoPreco==="sugerido"?700:500,background:modoPreco==="sugerido"?"#7b1a0a":"#f0f0f0",color:modoPreco==="sugerido"?"#fff":"#666"}}>
              🧮 Usar sugerido {precoSugerido>0?`(${fmtBR(precoSugerido)})`:""}
            </button>
            <button onClick={()=>setModoPreco("manual")} style={{flex:1,padding:"7px 0",borderRadius:8,border:"none",cursor:"pointer",fontSize:12,fontWeight:modoPreco==="manual"?700:500,background:modoPreco==="manual"?"#7b1a0a":"#f0f0f0",color:modoPreco==="manual"?"#fff":"#666"}}>
              ✏️ Digitar manualmente
            </button>
          </div>

          {/* Campo manual */}
          {modoPreco==="manual"&&(
            <div style={{marginBottom:10}}>
              <div style={{fontSize:11,color:"#888",marginBottom:3}}>Preço a aplicar (R$)</div>
              <InputDinheiro value={precoManual} onChange={setPrecoManual}
                style={{width:"100%",padding:"8px 10px",border:"1.5px solid #e0e0e0",borderRadius:8,fontSize:13,color:"#333",outline:"none",boxSizing:"border-box",background:"#fff"}}/>
              {margemFinal!==null&&precoManual&&(
                <div style={{fontSize:11,color:margemFinal>=m?"#10b981":margemFinal>=m*0.8?"#f59e0b":"#ef4444",marginTop:4,fontWeight:600}}>
                  → Margem resultante: {pct1(margemFinal)} {margemFinal>=m?"✅":"⚠️"}
                </div>
              )}
            </div>
          )}

          {/* Botão aplicar */}
          <button
            onClick={aplicarAoCardapio}
            disabled={aplicando||precoFinal<=0}
            style={{width:"100%",background:precoFinal>0?"linear-gradient(135deg,#7b1a0a,#c0392b)":"#ccc",color:"#fff",border:"none",borderRadius:9,padding:"10px 0",fontWeight:700,fontSize:13,cursor:precoFinal>0?"pointer":"not-allowed"}}
          >
            {aplicando?"⏳ Atualizando...":`📤 Aplicar ${precoFinal>0?fmtBR(precoFinal):"R$ —"} ao cardápio`}
          </button>

          {aplicadoMsg&&(
            <div style={{marginTop:8,padding:"8px 10px",borderRadius:8,background:aplicadoMsg.tipo==="ok"?"#d1fae5":"#fee2e2",color:aplicadoMsg.tipo==="ok"?"#065f46":"#991b1b",fontSize:12,fontWeight:600}}>
              {aplicadoMsg.txt}
            </div>
          )}
        </div>
      )}

      {c===0&&<div style={{fontSize:11,color:"#bbb",textAlign:"center"}}>Preencha o custo de compra para calcular</div>}
    </div>
  );
}

// ── DROPDOWN CARDÁPIO ─────────────────────────────────────────
// Busca com autocompletar para escolher um item do estoque. Pedido da dona
// (21/10/2026): a lista com TODOS os itens abria a tela inteira no celular.
// Digita parte do nome (sem diferença de acento ou maiúscula) e toca no item;
// Enter pega o primeiro. Escolhido, mostra o item com "trocar".
const semAcento = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
function BuscaItem({ itens = [], valor = "", onEscolher, placeholder = "Digite para buscar...", descrever }) {
  const [q, setQ] = useState("");
  const [trocando, setTrocando] = useState(false);
  const sel = itens.find(i => i._id === valor);
  const txt = (i) => (descrever ? descrever(i) : i.nome);
  const termos = semAcento(q).trim().split(/\s+/).filter(Boolean);
  const comeca = (i) => (semAcento(i.nome).startsWith(termos[0]) ? 0 : 1);
  const achados = termos.length
    ? itens.filter(i => termos.every(t => semAcento(i.nome).includes(t)))
        .sort((a, b) => comeca(a) - comeca(b) || String(a.nome).localeCompare(String(b.nome), "pt-BR", { sensitivity: "base" }))
        .slice(0, 8)
    : [];
  const escolher = (i) => { onEscolher(i._id); setQ(""); setTrocando(false); };
  const base = { width: "100%", padding: "8px 10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 13, color: "#333", outline: "none", boxSizing: "border-box", background: "#fff" };
  if (sel && !trocando) {
    return (
      <div style={{ ...base, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, borderColor: "#cbd5e1", background: "#f8fafc" }}>
        <span style={{ fontWeight: 700, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{txt(sel)}</span>
        <button onClick={() => { setTrocando(true); setQ(""); }} style={{ background: "none", border: "none", color: "#7b1a0a", fontWeight: 700, fontSize: 12, cursor: "pointer", padding: 0, flexShrink: 0 }}>trocar</button>
      </div>
    );
  }
  return (
    <div style={{ width: "100%", minWidth: 0 }}>
      <input value={q} autoFocus={trocando} onChange={e => setQ(e.target.value)} placeholder={placeholder}
        onKeyDown={e => { if (e.key === "Enter" && achados[0]) { e.preventDefault(); escolher(achados[0]); } if (e.key === "Escape" && sel) setTrocando(false); }}
        style={base} />
      {termos.length > 0 && (
        <div style={{ border: "1px solid #e5e7eb", borderRadius: 8, marginTop: 4, background: "#fff", overflow: "hidden", boxShadow: "0 4px 12px rgba(0,0,0,0.08)" }}>
          {achados.length === 0
            ? <div style={{ padding: "9px 10px", fontSize: 12, color: "#999" }}>Nada encontrado com "{q}"</div>
            : achados.map(i => (
              <button key={i._id} onClick={() => escolher(i)} style={{ display: "block", width: "100%", textAlign: "left", padding: "11px 10px", border: "none", borderBottom: "1px solid #f3f4f6", background: "#fff", fontSize: 13, color: "#222", cursor: "pointer" }}>{txt(i)}</button>
            ))}
        </div>
      )}
      {sel && trocando && <button onClick={() => setTrocando(false)} style={{ marginTop: 4, background: "none", border: "none", color: "#888", fontSize: 11.5, cursor: "pointer", padding: 0 }}>manter {sel.nome}</button>}
    </div>
  );
}

function CardapioDropdown({ valor, onChange, nomeManual, onNomeManual, cardapio = [] }) {
  const [busca, setBusca] = useState("");
  const [aberto, setAberto] = useState(false);
  const selecionados = Array.isArray(valor) ? valor : (valor||"").split(",").map(s=>s.trim()).filter(Boolean);
  const itensCardapio = cardapio.filter(i=>i.ativo!==false);
  const termoBusca = onNomeManual ? (nomeManual||"") : busca;
  const filtrados = termoBusca.trim()
    ? itensCardapio.filter(i=>i.nome.toLowerCase().includes(termoBusca.toLowerCase()))
    : itensCardapio;

  function toggle(nome) {
    const nova = selecionados.includes(nome)
      ? selecionados.filter(n=>n!==nome)
      : [...selecionados, nome];
    onChange(nova);
  }
  function remover(nome) { onChange(selecionados.filter(n=>n!==nome)); }

  return (
    <div style={{position:"relative"}}>
      {selecionados.length>0&&(
        <div style={{display:"flex",flexWrap:"wrap",gap:5,marginBottom:6}}>
          {selecionados.map(n=>(
            <span key={n} style={{display:"inline-flex",alignItems:"center",gap:4,background:"#7b1a0a",color:"#fff",borderRadius:20,padding:"3px 10px",fontSize:12,fontWeight:600}}>
              {n}
              <span onClick={()=>remover(n)} style={{cursor:"pointer",fontSize:14,lineHeight:1,opacity:0.8}}>×</span>
            </span>
          ))}
        </div>
      )}
      <div style={{position:"relative"}}>
        <input
          value={onNomeManual ? (nomeManual||"") : busca}
          onChange={e=>{
            if(onNomeManual) onNomeManual(e.target.value);
            else setBusca(e.target.value);
            setAberto(true);
          }}
          onFocus={()=>setAberto(true)}
          placeholder={selecionados.length===0?"Buscar ou digitar nome...":"Adicionar mais itens..."}
          style={{width:"100%",padding:"8px 10px",border:"1.5px solid #e0e0e0",borderRadius:aberto&&filtrados.length>0?"8px 8px 0 0":"8px",fontSize:13,color:"#333",outline:"none",boxSizing:"border-box"}}
        />
        {(onNomeManual ? nomeManual : busca)&&(
          <span onClick={()=>{if(onNomeManual)onNomeManual("");else setBusca("");setAberto(false);}} style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",cursor:"pointer",color:"#aaa",fontSize:16}}>×</span>
        )}
      </div>
      {aberto&&filtrados.length>0&&(
        <div style={{position:"absolute",zIndex:99,width:"100%",maxHeight:200,overflowY:"auto",background:"#fff",border:"1.5px solid #e0e0e0",borderTop:"none",borderRadius:"0 0 8px 8px",boxShadow:"0 6px 20px rgba(0,0,0,0.12)"}}>
          {filtrados.map(item=>{
            const sel = selecionados.includes(item.nome);
            return(
              <div key={item.id} onClick={()=>{
                toggle(item.nome);
                if(onNomeManual) onNomeManual(item.nome);
                else setBusca("");
                setAberto(false);
              }}
                style={{padding:"9px 12px",cursor:"pointer",fontSize:13,display:"flex",justifyContent:"space-between",alignItems:"center",background:sel?"#fef0ed":"#fff",borderBottom:"1px solid #f5f5f5"}}
                onMouseEnter={e=>e.currentTarget.style.background=sel?"#fde8e4":"#f8f7f5"}
                onMouseLeave={e=>e.currentTarget.style.background=sel?"#fef0ed":"#fff"}>
                <span style={{fontWeight:sel?600:400,color:sel?"#7b1a0a":"#333"}}>{item.nome}</span>
                <span style={{fontSize:11,color:"#aaa"}}>{fmtBR(item.preco)}</span>
              </div>
            );
          })}
        </div>
      )}
      {aberto&&<div style={{position:"fixed",inset:0,zIndex:98}} onClick={()=>setAberto(false)}/>}
    </div>
  );
}

// ── ABA ESTOQUE ───────────────────────────────────────────────
function Estoque({ backendUrl, cardapio = [] }) {
  const [itens, setItens] = useState([]);
  const [movs, setMovs] = useState([]);
  const [relConsumo, setRelConsumo] = useState([]);
  const [subAba, setSubAba] = useState("painel");
  const [selItem, setSelItem] = useState(null);
  const [novoForm, setNovoForm] = useState(false);
  const [entradaForm, setEntradaForm] = useState(null);
  const [ajusteForm, setAjusteForm] = useState(null);
  const [editando, setEditando] = useState(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const [novo, setNovo] = useState({ nome:"", categoria:"", unidade:"un", quantidade:"", minimo:"", cardapioNomes:"", consumoPorVenda:"1", tipo:"normal", capacidadeBarril:"", alertaTelefone:"", custoPorUnidade:"", margemDesejada:"", precoVendaAtual:"" });
  const [entradaQtd, setEntradaQtd] = useState("");
  const [entradaMotivo, setEntradaMotivo] = useState("entrada mercadoria");
  const [ajusteQtd, setAjusteQtd] = useState("");
  const [ajusteMotivo, setAjusteMotivo] = useState("ajuste manual");
  // Perda: espeto que caiu, queimou, estragou. Vários itens de uma vez, com o
  // mesmo motivo (pedido de 30/10/2026).
  // perdaForm = { fixo (id do item aberto, ou null), linhas: [{ id, item, qtd }], motivo, descricao }
  const [perdaForm, setPerdaForm] = useState(null);
  const linhaPerda = (item = null) => ({ id: Date.now() + Math.random(), item, qtd: "1" });
  const novaPerda = (item = null) => ({ fixo: item?._id || null, linhas: [linhaPerda(item)], motivo: "Caiu no chão", descricao: "" });
  // Relatório de perdas por semana, mês ou ano; refPerdas = um dia dentro do período
  const [modoPerdas, setModoPerdas] = useState("mes");
  const [refPerdas, setRefPerdas] = useState(hojeISO);
  const [relPerdas, setRelPerdas] = useState(null);
  // Produção: matéria-prima vira produto pronto (3 kg de frango -> 40 espetos).
  // prodForm = { origem, produtoId, qtd, insumos: [{ estoqueId, qtd, auto }], obs, ultima }
  // auto = a quantidade segue a proporção da última produção até alguém digitar
  const [prodForm, setProdForm] = useState(null);
  const [modoProd, setModoProd] = useState("mes");
  const [refProd, setRefProd] = useState(hojeISO);
  const [relProd, setRelProd] = useState(null);
  const salvarPrecoTimer = useRef(null);
  // Limpa o timer de debounce ao desmontar
  useEffect(() => () => { if (salvarPrecoTimer.current) clearTimeout(salvarPrecoTimer.current); }, []);

  // Dropdown cascata para vínculo com cardápio
  // Aviso fixo embaixo da tela (antes ficava no fim da lista e ninguém via).
  // Um aviso novo não é apagado pelo relógio do anterior.
  const timerMsg = useRef(null);
  function showMsg(texto, tipo="ok") {
    setMsg({texto,tipo});
    clearTimeout(timerMsg.current);
    // Mensagem longa (perda de vários itens) fica mais tempo na tela
    timerMsg.current = setTimeout(()=>setMsg(null), Math.max(tipo==="ok" ? 5000 : 7000, String(texto).length * 55));
  }

  async function carregar() {
    try {
      const r = await authFetch(backendUrl+"/estoque");
      if(r.ok) setItens(await r.json());
    } catch {}
  }

  async function carregarConsumo() {
    try {
      const r = await authFetch(backendUrl+"/estoque/relatorio/consumo");
      if(r.ok) setRelConsumo(await r.json());
    } catch {}
  }

  async function carregarMovs(id) {
    try {
      const r = await authFetch(backendUrl+`/estoque/${id}/movimentacoes`);
      if(r.ok) setMovs(await r.json());
    } catch {}
  }

  useEffect(() => { carregar(); }, []);
  useEffect(() => { if(subAba==="consumo") carregarConsumo(); }, [subAba]);
  async function carregarPerdas(modo = modoPerdas, ref = refPerdas) {
    try {
      const r = await authFetch(backendUrl + "/estoque/perdas?" + consultaPeriodo(modo, ref));
      if (r.ok) setRelPerdas(await r.json());
    } catch {}
  }
  useEffect(() => { if (subAba === "perdas") carregarPerdas(modoPerdas, refPerdas); }, [subAba, modoPerdas, refPerdas]);
  async function carregarProducao(modo = modoProd, ref = refProd) {
    try {
      const r = await authFetch(backendUrl + "/estoque/producao?" + consultaPeriodo(modo, ref));
      if (r.ok) setRelProd(await r.json());
    } catch {}
  }
  useEffect(() => { if (subAba === "producao") carregarProducao(modoProd, refProd); }, [subAba, modoProd, refProd]);
  useEffect(() => { if(selItem) carregarMovs(selItem._id); }, [selItem]);

  const inp = { width:"100%", padding:"8px 10px", border:"1.5px solid #e0e0e0", borderRadius:8, fontSize:13, color:"#333", outline:"none", boxSizing:"border-box" };

  async function criarItem() {
    if(!novo.nome.trim()) return showMsg("Nome é obrigatório.","erro");
    setSaving(true);
    try {
      const body = { ...novo, quantidade:parseFloat(novo.quantidade)||0, minimo:parseFloat(novo.minimo)||0, consumoPorVenda:parseFloat(novo.consumoPorVenda)||1, capacidadeBarril:parseFloat(novo.capacidadeBarril)||0, cardapioNomes:novo.cardapioNomes.split(",").map(s=>s.trim()).filter(Boolean), custoPorUnidade:parseMoedaGlobal(novo.custoPorUnidade), margemDesejada:parsePct(novo.margemDesejada), precoVendaAtual:parseMoedaGlobal(novo.precoVendaAtual) };
      const r = await authFetch(backendUrl+"/estoque",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      if(!r.ok) return showMsg((await r.json()).erro||"Erro ao criar.","erro");
      showMsg(`✅ ${novo.nome} cadastrado!`);
      setNovo({nome:"",categoria:"",unidade:"un",quantidade:"",minimo:"",cardapioNomes:"",consumoPorVenda:"1",tipo:"normal",capacidadeBarril:"",alertaTelefone:"",custoPorUnidade:"",margemDesejada:"",precoVendaAtual:""});
      setNovoForm(false);
      carregar();
    } catch { showMsg("Erro de conexão.","erro"); }
    setSaving(false);
  }

  async function salvarEdicao() {
    setSaving(true);
    try {
      const body = {
        ...editando,
        cardapioNomes: typeof editando.cardapioNomes === "string" ? editando.cardapioNomes.split(",").map(s=>s.trim()).filter(Boolean) : editando.cardapioNomes,
        // Campos com mascara de moeda: converter antes de enviar (Number no schema)
        custoPorUnidade: parseMoedaGlobal(editando.custoPorUnidade),
        precoVendaAtual: parseMoedaGlobal(editando.precoVendaAtual),
        margemDesejada:  parsePct(editando.margemDesejada),
        // Digitado com vírgula ("0,4") parava no parseFloat e virava 1
        quantidade:      lerDecimal(editando.quantidade) || 0,
        minimo:          lerDecimal(editando.minimo) || 0,
        consumoPorVenda: lerDecimal(editando.consumoPorVenda) || 1,
      };
      if(!String(editando.nome||"").trim()){ setSaving(false); return showMsg("O nome não pode ficar em branco.","erro"); }
      const r = await authFetch(backendUrl+`/estoque/${editando._id}`,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      if(!r.ok){ const e = await r.json().catch(()=>({})); setSaving(false); return showMsg(e.erro||"Erro ao salvar.","erro"); }
      showMsg("✅ Alterações salvas!");
      setEditando(null);
      if(selItem) setSelItem(itens.find(i=>i._id===selItem._id));
      carregar();
    } catch { showMsg("Erro de conexão.","erro"); }
    setSaving(false);
  }

  // Entrada e ajuste mostravam "✅" mesmo quando o servidor recusava
  // (quantidade negativa, item inexistente). Agora lê a resposta.
  async function darEntrada() {
    const q = lerDecimal(entradaQtd);
    if(!(q>0)) return showMsg("Informe a quantidade.","erro");
    setSaving(true);
    try {
      const r = await authFetch(backendUrl+`/estoque/${entradaForm._id}/entrada`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({quantidade:q,motivo:entradaMotivo})});
      if(!r.ok){ const e = await r.json().catch(()=>({})); showMsg(e.erro||"Não foi possível dar entrada.","erro"); setSaving(false); return; }
      showMsg(`✅ +${q} ${entradaForm.unidade} adicionados!`);
      setEntradaForm(null); setEntradaQtd(""); carregar();
      if(selItem?._id===entradaForm._id) carregarMovs(entradaForm._id);
    } catch { showMsg("Erro de conexão.","erro"); }
    setSaving(false);
  }

  async function darAjuste() {
    const q = lerDecimal(ajusteQtd);
    if(ajusteQtd===""||!Number.isFinite(q)||q<0) return showMsg("Informe a quantidade (0 ou mais).","erro");
    setSaving(true);
    try {
      const r = await authFetch(backendUrl+`/estoque/${ajusteForm._id}/ajuste`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({quantidade:q,motivo:ajusteMotivo})});
      if(!r.ok){ const e = await r.json().catch(()=>({})); showMsg(e.erro||"Não foi possível ajustar.","erro"); setSaving(false); return; }
      showMsg(`✅ Estoque ajustado para ${q} ${ajusteForm.unidade}.`);
      setAjusteForm(null); setAjusteQtd(""); carregar();
      if(selItem?._id===ajusteForm._id) carregarMovs(ajusteForm._id);
    } catch { showMsg("Erro de conexão.","erro"); }
    setSaving(false);
  }

  // Cada linha vira um lançamento próprio, com o mesmo motivo. Se alguma
  // falhar, as outras ficam lançadas e o formulário fica só com as que faltam.
  async function lancarPerda() {
    const f = perdaForm;
    if (!f) return;
    const linhas = f.linhas || [];
    const varias = linhas.length > 1;
    for (const [n, l] of linhas.entries()) {
      if (!l.item) return showMsg(varias ? `Escolha o item ${n + 1} (ou tire a linha).` : "Escolha o item.", "erro");
      if (!(lerDecimal(l.qtd) > 0)) return showMsg(varias ? `Informe quanto se perdeu de ${l.item.nome}.` : "Informe quantos foram perdidos.", "erro");
    }
    const motivo = f.motivo;
    const descricao = String(f.descricao || "").trim();
    if (motivo === "Outro" && !descricao) return showMsg("Escreva o que aconteceu.", "erro");
    setSaving(true);
    const feitas = [], falhas = [];
    let erro = "";
    for (const l of linhas) {
      const q = lerDecimal(l.qtd);
      try {
        const r = await authFetch(backendUrl + `/estoque/${l.item._id}/perda`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ quantidade: q, motivo, descricao }) });
        if (!r.ok) { const e = await r.json().catch(() => ({})); erro = e.erro || "Não foi possível lançar a perda."; falhas.push(l); continue; }
        const d = await r.json().catch(() => ({}));
        feitas.push({ item: l.item, q, antes: qtdNum(l.item.quantidade), depois: d.quantidade });
      } catch { erro = "Erro de conexão."; falhas.push(l); }
    }
    const u = (it) => (it.tipo === "chopp" ? "L" : it.unidade);
    if (feitas.length === 1 && !falhas.length) {
      const x = feitas[0];
      showMsg(x.antes < x.q
        ? `🗑️ Perda lançada: ${qtdBR(x.q)} ${u(x.item)} de ${x.item.nome}. O estoque tinha só ${qtdBR(x.antes)} ${u(x.item)} e ficou em 0 — confira se as entradas foram lançadas.`
        : `🗑️ Perda lançada: ${qtdBR(x.q)} ${u(x.item)} de ${x.item.nome}. Estoque: ${qtdBR(x.antes)} → ${qtdBR(x.depois)} ${u(x.item)}.`);
    } else if (feitas.length) {
      const zerou = feitas.filter(x => x.antes < x.q);
      showMsg(`🗑️ ${feitas.length === 1 ? "1 perda lançada" : feitas.length + " perdas lançadas"}: ${feitas.map(x => `${qtdBR(x.q)} ${u(x.item)} de ${x.item.nome}`).join(", ")}.`
        + (zerou.length ? ` Ficaram em 0 (o estoque tinha menos): ${zerou.map(x => x.item.nome).join(", ")} — confira as entradas.` : "")
        + (falhas.length ? ` ⚠️ Não lançou: ${falhas.map(l => l.item.nome).join(", ")} (${erro}). Continua no formulário para tentar de novo.` : ""),
        falhas.length ? "erro" : "ok");
    } else showMsg(erro, "erro");
    if (feitas.length) {
      carregar();
      if (selItem && feitas.some(x => x.item._id === selItem._id)) carregarMovs(selItem._id);
      if (subAba === "perdas") carregarPerdas();
    }
    setPerdaForm(falhas.length ? { ...f, linhas: falhas } : null);
    setSaving(false);
  }

  // ── Produção ──
  const unidDe = (it) => (it?.tipo === "chopp" ? "L" : (it?.unidade || "un"));
  const fmtQ = (n) => String(Math.round((Number(n) || 0) * 1000) / 1000).replace(".", ",");
  // Recalcula as quantidades "auto" pela proporção da última produção
  function recalcularProd(f) {
    const ult = f.ultima, q = lerDecimal(f.qtd);
    if (!ult || !(ult.produto?.quantidade > 0)) return f;
    return { ...f, insumos: f.insumos.map(l => {
      if (!l.auto) return l;
      const ui = (ult.insumos || []).find(i => String(i.estoqueId) === l.estoqueId);
      if (!ui) return l;
      return { ...l, qtd: q > 0 ? fmtQ(ui.quantidade / ult.produto.quantidade * q) : "" };
    }) };
  }
  // Aberta de um item: se ele está no cardápio é o produto; se não, é a matéria-prima
  function abrirProducao(base) {
    const comoProduto = !!base && ehEspetoEst(base);
    setProdForm({
      origem: base?._id || null,
      produtoId: comoProduto ? base._id : "",
      qtd: "",
      insumos: [{ estoqueId: base && !comoProduto ? base._id : "", qtd: "", auto: false }],
      obs: "", ultima: null,
    });
    if (comoProduto) carregarUltimaProducao(base._id);
  }
  async function carregarUltimaProducao(produtoId) {
    let ult = null;
    try {
      const r = await authFetch(backendUrl + "/estoque/producao/ultima/" + produtoId);
      if (r.ok) ult = (await r.json()).ultima || null;
    } catch {}
    setProdForm(p => {
      if (!p || p.produtoId !== produtoId) return p;
      if (!ult) return { ...p, ultima: null };
      const existentes = (ult.insumos || []).filter(i => itens.some(x => x._id === String(i.estoqueId)));
      const vazio = p.insumos.every(l => !l.estoqueId);
      // Sem ingrediente escolhido: repete os da última vez. Com ingrediente já
      // escolhido (aberta pela matéria-prima), só passa a sugerir a quantidade.
      const insumos = vazio && existentes.length
        ? existentes.map(i => ({ estoqueId: String(i.estoqueId), qtd: "", auto: true }))
        : p.insumos.map(l => (l.qtd === "" ? { ...l, auto: true } : l));
      return recalcularProd({ ...p, ultima: ult, insumos });
    });
  }
  function escolherProdutoProd(id) {
    setProdForm(p => ({ ...p, produtoId: id, ultima: null }));
    if (id) carregarUltimaProducao(id);
  }
  async function lancarProducao() {
    const f = prodForm;
    const produto = itens.find(i => i._id === f?.produtoId);
    if (!produto) return showMsg("Escolha o que foi produzido.", "erro");
    const q = lerDecimal(f.qtd);
    if (!(q > 0)) return showMsg("Informe quantos foram produzidos.", "erro");
    const linhas = f.insumos.filter(l => l.estoqueId || String(l.qtd).trim());
    if (linhas.length === 0) return showMsg("Informe o que foi usado (ex.: frango).", "erro");
    if (linhas.some(l => !l.estoqueId)) return showMsg("Escolha cada ingrediente usado.", "erro");
    if (linhas.some(l => !(lerDecimal(l.qtd) > 0))) return showMsg("Informe quanto foi usado de cada ingrediente.", "erro");
    setSaving(true);
    try {
      const r = await authFetch(backendUrl + "/estoque/producao", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        produtoId: produto._id, quantidade: q, observacao: f.obs || "",
        insumos: linhas.map(l => ({ estoqueId: l.estoqueId, quantidade: lerDecimal(l.qtd) })),
      }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { showMsg(d.erro || "Não foi possível lançar a produção.", "erro"); setSaving(false); return; }
      const u = unidDe(produto);
      const custo = d.produto?.custoUnitario != null ? ` Custo: ${fmtBR(d.produto.custoUnitario)} cada.` : "";
      const faltou = (d.faltou || []).map(x => `${x.nome} tinha só ${fmtQ(x.tinha)} ${x.unidade}`).join("; ");
      showMsg(`🔪 Produção lançada: +${fmtQ(q)} ${u} de ${produto.nome}.${custo}${faltou ? ` Atenção: ${faltou} e ficou em 0 — confira as entradas.` : ""}`);
      setProdForm(null); carregar();
      if (selItem) carregarMovs(selItem._id);
      if (subAba === "producao") carregarProducao();
    } catch { showMsg("Erro de conexão.", "erro"); }
    setSaving(false);
  }
  async function desfazerProducao(pr) {
    if (!window.confirm(`Desfazer a produção de ${fmtQ(pr.produto.quantidade)} ${pr.produto.unidade} de ${pr.produto.nome}? Os ingredientes voltam para o estoque e o produto sai.`)) return;
    try {
      const r = await authFetch(backendUrl + "/estoque/producao/" + pr._id, { method: "DELETE" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return showMsg(d.erro || "Não foi possível desfazer.", "erro");
      showMsg(d.semSaldo > 0
        ? `Produção desfeita. ${fmtQ(d.semSaldo)} ${pr.produto.unidade} de ${pr.produto.nome} já tinham saído (vendidos): o produto ficou em 0.`
        : "Produção desfeita: ingredientes devolvidos.");
      carregar(); carregarProducao();
    } catch { showMsg("Erro de conexão.", "erro"); }
  }

  async function deletarItem(id) {
    if(!window.confirm("Remover este item do estoque?")) return;
    try {
      const r = await authFetch(backendUrl+`/estoque/${id}`,{method:"DELETE"});
      if(!r.ok) return showMsg("Erro ao remover.","erro");
      if(selItem?._id===id) setSelItem(null);
      carregar();
    }
    catch { showMsg("Erro ao remover.","erro"); }
  }

  // Cálculo do barril de chopp
  function pctBarril(item) {
    if(item.tipo!=="chopp"||!(Number(item.capacidadeBarril)>0)) return null;
    return Math.min(100, Math.max(0, (qtdNum(item.quantidade)/Number(item.capacidadeBarril))*100));
  }

  const criticos = itens.filter(i=>qtdNum(i.quantidade)<=qtdNum(i.minimo));

  // ── Categorias do estoque ──
  // Sem categoria própria, o item usa a do cardápio a que está ligado
  // (Coraçãozinho -> "Tradicionais"): a dona não precisa configurar nada.
  // Só insumo sem vínculo (carvão, pão) pede uma categoria escolhida.
  const SEM_CAT = "Sem categoria";
  const chaveNome = (s) => String(s || "").trim().toLowerCase();
  function categoriaDoCardapio(it) {
    for (const n of (it.cardapioNomes || [])) {
      const c = cardapio.find(x => chaveNome(x.nome) === chaveNome(n));
      if (c?.categoria) return c.categoria;
    }
    return "";
  }
  const categoriaDe = (it) => String(it.categoria || "").trim() || categoriaDoCardapio(it) || SEM_CAT;
  const catsEstoque = (() => {
    const l = ordenarCategorias(itens.map(categoriaDe)).filter(c => c !== SEM_CAT);
    return itens.some(i => categoriaDe(i) === SEM_CAT) ? [...l, SEM_CAT] : l;
  })();
  // Sugestões para o campo Categoria: as que já existem + as do cardápio + comuns de insumo
  const sugestoesCat = [...new Set([...itens.map(i => String(i.categoria || "").trim()), ...cardapio.map(c => c.categoria), "Insumos", "Carnes", "Bebidas", "Descartáveis", "Limpeza"].filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "pt-BR", { sensitivity: "base" }));
  const [filtroCat, setFiltroCat] = useState("todos");
  const [buscaEst, setBuscaEst] = useState("");

  // Formulário de perda (o mesmo no item e no lançamento rápido da lista)
  const MOTIVOS_PERDA = ["Caiu no chão", "Queimou", "Estragou / venceu", "Outro"];
  const formPerda = (comEscolha) => {
    const f = perdaForm; if (!f) return null;
    const linhas = f.linhas || [];
    const varias = linhas.length > 1;
    const mudar = (id, campo, valor) => setPerdaForm(p => ({ ...p, linhas: p.linhas.map(l => (l.id === id ? { ...l, [campo]: valor } : l)) }));
    const btnQtd = {width:44,height:44,borderRadius:10,border:"1.5px solid #e0e0e0",background:"#fff",fontSize:20,fontWeight:800,cursor:"pointer",color:"#7b1a0a"};
    return (
      <div style={{background:"#fff",borderRadius:14,padding:16,border:"1.5px solid #f97316",boxShadow:"0 2px 12px rgba(0,0,0,0.1)"}}>
        <div style={{fontWeight:700,fontSize:14,marginBottom:10}}>🗑️ Lançar perda{!comEscolha&&linhas[0]?.item?` — ${linhas[0].item.nome}`:""}</div>
        {linhas.map((l, n) => {
          const unid = l.item ? (l.item.tipo === "chopp" ? "L" : l.item.unidade) : "";
          const usados = linhas.filter(x => x.id !== l.id && x.item).map(x => x.item._id); // o mesmo item não entra duas vezes
          const antes = l.item ? qtdNum(l.item.quantidade) : 0, q = lerDecimal(l.qtd) || 0, depois = Math.max(0, antes - q);
          return (
            <div key={l.id} style={varias?{border:"1px solid #fed7aa",background:"#fffaf5",borderRadius:10,padding:10,marginBottom:8}:{marginBottom:8}}>
              {varias&&(
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                  <span style={{fontSize:11,fontWeight:700,color:"#c2410c"}}>Item {n+1}</span>
                  <button onClick={()=>setPerdaForm(p=>({...p,linhas:p.linhas.filter(x=>x.id!==l.id)}))} style={{background:"none",border:"none",color:"#b91c1c",fontSize:12,fontWeight:700,cursor:"pointer",padding:0}}>✕ tirar</button>
                </div>
              )}
              {comEscolha&&(
                <div style={{marginBottom:8}}>
                  {!varias&&<div style={{fontSize:11,color:"#888",marginBottom:3}}>Item</div>}
                  <BuscaItem itens={itens.filter(i=>!usados.includes(i._id))} valor={l.item?._id||""} placeholder="Digite o item (ex.: frango, chopp)"
                    descrever={i=>`${i.nome} (${qtdBR(i.quantidade)} ${i.tipo==="chopp"?"L":i.unidade})`}
                    onEscolher={id=>mudar(l.id,"item",itens.find(i=>i._id===id)||null)}/>
                </div>
              )}
              <div style={{fontSize:11,color:"#888",marginBottom:3}}>Quantidade perdida{unid?` (${unid})`:""}</div>
              <div style={{display:"flex",gap:6,alignItems:"center"}}>
                <button onClick={()=>mudar(l.id,"qtd",String(Math.max(1,(lerDecimal(l.qtd)||0)-1)))} style={btnQtd}>−</button>
                <input value={l.qtd} onChange={e=>mudar(l.id,"qtd",e.target.value.replace(/[^\d.,]/g,""))} inputMode="decimal" style={{...inp,textAlign:"center",fontSize:18,fontWeight:800,flex:1}}/>
                <button onClick={()=>mudar(l.id,"qtd",String((lerDecimal(l.qtd)||0)+1))} style={btnQtd}>+</button>
              </div>
              {l.item&&(
                <div style={{marginTop:6,padding:"7px 10px",borderRadius:9,fontSize:12.5,background:antes<q?"#fef3c7":"#f8f7f5",color:antes<q?"#92400e":"#555"}}>
                  Em estoque: <strong>{qtdBR(antes)} {unid}</strong> → fica <strong>{qtdBR(depois)} {unid}</strong>
                  {antes<q&&<div style={{marginTop:2}}>O estoque tem menos do que a perda: vai ficar em 0. Confira se as entradas foram lançadas.</div>}
                </div>
              )}
            </div>
          );
        })}
        {comEscolha&&linhas.length<30&&(
          <button onClick={()=>setPerdaForm(p=>({...p,linhas:[...p.linhas,linhaPerda()]}))} style={{width:"100%",marginBottom:10,background:"#fff",color:"#c2410c",border:"1.5px dashed #fdba74",borderRadius:10,padding:"9px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>+ Outro item</button>
        )}
        <div style={{marginBottom:10}}>
          <div style={{fontSize:11,color:"#888",marginBottom:4}}>Motivo{varias?" (vale para todos os itens)":""}</div>
          <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
            {MOTIVOS_PERDA.map(m=>(
              <button key={m} onClick={()=>setPerdaForm(p=>({...p,motivo:m}))} style={{padding:"8px 12px",borderRadius:20,border:`2px solid ${f.motivo===m?"#f97316":"#e0e0e0"}`,background:f.motivo===m?"#fff7ed":"#fff",color:f.motivo===m?"#c2410c":"#555",fontWeight:f.motivo===m?700:500,fontSize:13,cursor:"pointer"}}>{m}</button>
            ))}
          </div>
        </div>
        <div style={{marginBottom:10}}>
          <div style={{fontSize:11,color:"#888",marginBottom:3}}>O que aconteceu? {f.motivo==="Outro"?<span style={{color:"#c2410c"}}>(obrigatório em "Outro")</span>:"(opcional)"}</div>
          <textarea value={f.descricao||""} onChange={e=>setPerdaForm(p=>({...p,descricao:e.target.value}))} rows={2} maxLength={200}
            placeholder="ex.: caíram da grelha na hora de virar" style={{...inp,resize:"vertical",fontFamily:"inherit"}}/>
        </div>
        <div style={{display:"flex",gap:8}}>
          <button onClick={lancarPerda} disabled={saving} style={{flex:1,background:"linear-gradient(135deg,#c2410c,#f97316)",color:"#fff",border:"none",borderRadius:10,padding:"11px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>{saving?"Salvando...":varias?`🗑️ Confirmar ${linhas.length} perdas`:"🗑️ Confirmar perda"}</button>
          <button onClick={()=>setPerdaForm(null)} style={{background:"#f0f0f0",color:"#555",border:"none",borderRadius:10,padding:"11px 16px",fontWeight:600,fontSize:13,cursor:"pointer"}}>Cancelar</button>
        </div>
      </div>
    );
  };
  // Só espeto vira produto de uma produção (pedido da dona, 17/10/2026): item
  // de categoria de espeto (dele ou do cardápio ligado) ou com "espeto" no nome
  const ehEspetoEst = (it) => [String(it?.categoria || "").trim(), categoriaDoCardapio(it || {})].some(c => CATEGORIAS_ESPETO.includes(c)) || /espet/i.test(it?.nome || "");
  const formProducao = () => {
    const f = prodForm; if (!f) return null;
    const produto = itens.find(i=>i._id===f.produtoId);
    const qtdProd = lerDecimal(f.qtd) || 0;
    const linhas = f.insumos.map(l=>({ ...l, est: itens.find(i=>i._id===l.estoqueId), q: lerDecimal(l.qtd) || 0 }));
    const escolhidas = linhas.filter(l=>l.est);
    const custoTotal = escolhidas.reduce((s,l)=>s + l.q*(Number(l.est.custoPorUnidade)||0), 0);
    const semCusto = escolhidas.filter(l=>!(Number(l.est.custoPorUnidade)>0)).map(l=>l.est.nome);
    const custoUn = escolhidas.length>0 && semCusto.length===0 && qtdProd>0 ? custoTotal/qtdProd : null;
    const ult = f.ultima;
    const setLinha = (idx, mud) => setProdForm(p=>recalcularProd({ ...p, insumos: p.insumos.map((l,i)=>i===idx?{...l,...mud}:l) }));
    return (
      <div style={{background:"#fff",borderRadius:14,padding:16,border:"1.5px solid #8b5cf6",boxShadow:"0 2px 12px rgba(0,0,0,0.1)"}}>
        <div style={{fontWeight:700,fontSize:14,marginBottom:2}}>🔪 Produção</div>
        <div style={{fontSize:11.5,color:"#888",marginBottom:10}}>Matéria-prima vira produto pronto: os ingredientes saem do estoque e o produto entra. Frango que vira espeto e medalhão: uma produção para cada.</div>

        <div style={{marginBottom:8}}>
          <div style={{fontSize:11,color:"#888",marginBottom:3}}>O que foi feito</div>
          <BuscaItem itens={itens.filter(i=>ehEspetoEst(i)&&!f.insumos.some(l=>l.estoqueId===i._id))} valor={f.produtoId}
            placeholder="Digite o espeto (ex.: alcatra)" descrever={i=>`${i.nome} (${fmtQ(qtdNum(i.quantidade))} ${unidDe(i)})`}
            onEscolher={escolherProdutoProd}/>
          {!itens.some(ehEspetoEst)&&<div style={{fontSize:11.5,color:"#92400e",marginTop:4}}>Nenhum espeto no estoque. Cadastre o espeto em "+ Cadastrar item no estoque", ligado ao item do cardápio.</div>}
        </div>
        <div style={{marginBottom:6}}>
          <div style={{fontSize:11,color:"#888",marginBottom:3}}>Quantos foram feitos{produto?` (${unidDe(produto)})`:""}</div>
          <div style={{display:"flex",gap:6,alignItems:"center"}}>
            <button onClick={()=>setProdForm(p=>recalcularProd({...p,qtd:fmtQ(Math.max(0,(lerDecimal(p.qtd)||0)-1))}))} style={{width:44,height:44,borderRadius:10,border:"1.5px solid #e0e0e0",background:"#fff",fontSize:20,fontWeight:800,cursor:"pointer",color:"#5b21b6"}}>−</button>
            <input value={f.qtd} onChange={e=>{const v=e.target.value.replace(/[^\d.,]/g,""); setProdForm(p=>recalcularProd({...p,qtd:v}));}} inputMode="decimal" placeholder="ex.: 40" style={{...inp,textAlign:"center",fontSize:18,fontWeight:800,flex:1}}/>
            <button onClick={()=>setProdForm(p=>recalcularProd({...p,qtd:fmtQ((lerDecimal(p.qtd)||0)+1)}))} style={{width:44,height:44,borderRadius:10,border:"1.5px solid #e0e0e0",background:"#fff",fontSize:20,fontWeight:800,cursor:"pointer",color:"#5b21b6"}}>+</button>
          </div>
        </div>
        {ult&&(
          <div style={{fontSize:11.5,color:"#5b21b6",background:"#f5f3ff",borderRadius:8,padding:"6px 10px",marginBottom:8}}>
            Da última vez: {fmtQ(ult.produto.quantidade)} {ult.produto.unidade} com {(ult.insumos||[]).map(i=>`${fmtQ(i.quantidade)} ${i.unidade} de ${i.nome}`).join(" + ")}. As quantidades abaixo seguem essa proporção; é só corrigir se mudou.
          </div>
        )}

        <div style={{fontSize:11,color:"#888",margin:"6px 0 4px"}}>O que foi usado</div>
        {f.insumos.map((l,idx)=>{
          const est = itens.find(i=>i._id===l.estoqueId);
          return (
            <div key={idx} style={{display:"flex",gap:6,alignItems:"flex-start",marginBottom:6}}>
              <div style={{flex:1,minWidth:0}}>
                <BuscaItem itens={itens.filter(i=>i._id!==f.produtoId&&!f.insumos.some((x,j)=>j!==idx&&x.estoqueId===i._id))} valor={l.estoqueId}
                  placeholder="Digite o ingrediente" descrever={i=>`${i.nome} (${fmtQ(qtdNum(i.quantidade))} ${unidDe(i)})`}
                  onEscolher={id=>{const temNaUltima=!!(f.ultima?.insumos||[]).some(i=>String(i.estoqueId)===id); setLinha(idx,{estoqueId:id,auto:temNaUltima&&!String(l.qtd).trim()?true:l.auto&&temNaUltima});}}/>
              </div>
              <input value={l.qtd} onChange={e=>setLinha(idx,{qtd:e.target.value.replace(/[^\d.,]/g,""),auto:false})} inputMode="decimal" placeholder="qtd" style={{...inp,width:74,textAlign:"right",fontWeight:700,color:l.auto?"#5b21b6":"#333"}}/>
              <span style={{fontSize:12,color:"#888",width:22}}>{est?unidDe(est):""}</span>
              {f.insumos.length>1&&<button onClick={()=>setProdForm(p=>({...p,insumos:p.insumos.filter((_,j)=>j!==idx)}))} title="Tirar" style={{background:"#f3f4f6",border:"none",borderRadius:7,width:28,height:28,cursor:"pointer",color:"#888",flexShrink:0}}>×</button>}
            </div>
          );
        })}
        {f.insumos.length<10&&(
          <button onClick={()=>setProdForm(p=>({...p,insumos:[...p.insumos,{estoqueId:"",qtd:"",auto:false}]}))} style={{background:"none",border:"1.5px dashed #c4b5fd",color:"#5b21b6",borderRadius:9,padding:"7px 0",width:"100%",fontWeight:700,fontSize:12.5,cursor:"pointer",marginBottom:10}}>+ Outro ingrediente (ex.: queijo)</button>
        )}

        <div style={{marginBottom:10}}>
          <input value={f.obs||""} onChange={e=>setProdForm(p=>({...p,obs:e.target.value}))} maxLength={200} placeholder="Observação (opcional)" style={inp}/>
        </div>

        {(produto||escolhidas.length>0)&&(
          <div style={{marginBottom:10,padding:"8px 10px",borderRadius:9,fontSize:12.5,background:"#f8f7f5",color:"#555",display:"flex",flexDirection:"column",gap:3}}>
            {escolhidas.map(l=>{
              const antes = qtdNum(l.est.quantidade), falta = l.q > antes;
              return <div key={l.estoqueId} style={{color:falta?"#92400e":"#555"}}>{l.est.nome}: <strong>{fmtQ(antes)} → {fmtQ(Math.max(0,antes-l.q))} {unidDe(l.est)}</strong>{falta&&" — o estoque tem menos: vai ficar em 0"}</div>;
            })}
            {produto&&<div>{produto.nome}: <strong>{fmtQ(qtdNum(produto.quantidade))} → {fmtQ(qtdNum(produto.quantidade)+qtdProd)} {unidDe(produto)}</strong></div>}
            {custoUn!=null&&<div style={{color:"#065f46"}}>Custo: <strong>{fmtBR(custoTotal)}</strong> → <strong>{fmtBR(custoUn)} cada</strong> (vai para o Formador de Preço)</div>}
            {semCusto.length>0&&<div style={{color:"#92400e"}}>⚠️ Sem custo cadastrado: {semCusto.join(", ")}. O custo do produto não será calculado; cadastre no Formador de Preço do ingrediente.</div>}
          </div>
        )}

        <div style={{display:"flex",gap:8}}>
          <button onClick={lancarProducao} disabled={saving} style={{flex:1,background:"linear-gradient(135deg,#5b21b6,#8b5cf6)",color:"#fff",border:"none",borderRadius:10,padding:"11px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>{saving?"Salvando...":"🔪 Confirmar produção"}</button>
          <button onClick={()=>setProdForm(null)} style={{background:"#f0f0f0",color:"#555",border:"none",borderRadius:10,padding:"11px 16px",fontWeight:600,fontSize:13,cursor:"pointer"}}>Cancelar</button>
        </div>
      </div>
    );
  };
  const listaFiltrada = itens
    .filter(i => filtroCat === "todos" || categoriaDe(i) === filtroCat)
    .filter(i => !buscaEst.trim() || [i.nome, ...(i.cardapioNomes || [])].some(n => chaveNome(n).includes(chaveNome(buscaEst))));
  const grupos = catsEstoque.filter(c => c !== "todos")
    .map(c => ({ cat: c, itens: listaFiltrada.filter(i => categoriaDe(i) === c).sort((a, b) => String(a.nome).localeCompare(String(b.nome), "pt-BR", { sensitivity: "base" })) }))
    .filter(g => g.itens.length > 0);

  // ── DETALHE DO ITEM
  if(selItem) {
    const it = itens.find(i=>i._id===selItem._id)||selItem;
    const pct = pctBarril(it);
    return (
      <div style={{padding:"16px 14px",display:"flex",flexDirection:"column",gap:12}}>
        <datalist id="sugestoes-cat-estoque">{sugestoesCat.map(c=><option key={c} value={c}/>)}</datalist>
        <button onClick={()=>setSelItem(null)} style={{background:"none",border:"none",color:"#7b1a0a",fontWeight:700,fontSize:14,cursor:"pointer",textAlign:"left",padding:0}}>← Voltar</button>

        {editando ? (
          <div style={{background:"#fff",borderRadius:14,padding:16,border:"1.5px solid #7b1a0a",boxShadow:"0 2px 12px rgba(0,0,0,0.1)"}}>
            <div style={{fontWeight:700,fontSize:14,marginBottom:12}}>✏️ Editando: {editando.nome}</div>
            {[["nome","Nome"],["unidade","Unidade"],["minimo","Estoque mínimo"],["consumoPorVenda","Consumo por venda"],["alertaTelefone","Telefone alerta WhatsApp"]].map(([k,l])=>(
              <div key={k} style={{marginBottom:8}}>
                <div style={{fontSize:11,color:"#888",marginBottom:3}}>{l}</div>
                <input value={editando[k]||""} onChange={e=>setEditando(p=>({...p,[k]:e.target.value}))} style={inp}/>
              </div>
            ))}
            <div style={{marginBottom:8}}>
              <div style={{fontSize:11,color:"#888",marginBottom:6}}>Itens do cardápio vinculados</div>
              <CardapioDropdown
                cardapio={cardapio}
                valor={editando.cardapioNomes}
                onChange={lista=>setEditando(p=>({...p,cardapioNomes:lista}))}
              />
            </div>
            {(()=>{
              const nomes = Array.isArray(editando.cardapioNomes) ? editando.cardapioNomes : String(editando.cardapioNomes||"").split(",").map(s=>s.trim()).filter(Boolean);
              const auto = categoriaDoCardapio({cardapioNomes:nomes});
              return (
                <div style={{marginBottom:8}}>
                  <div style={{fontSize:11,color:"#888",marginBottom:3}}>Categoria {auto&&<span style={{color:"#1d4ed8"}}>(vazio = {auto}, a do cardápio)</span>}</div>
                  <input list="sugestoes-cat-estoque" value={editando.categoria||""} onChange={e=>setEditando(p=>({...p,categoria:e.target.value}))}
                    placeholder={auto || "Ex.: Insumos, Carnes, Bebidas"} maxLength={40} style={inp}/>
                </div>
              );
            })()}
            {editando.tipo==="chopp"&&<div style={{marginBottom:8}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Capacidade do barril (litros)</div><input type="number" value={editando.capacidadeBarril||""} onChange={e=>setEditando(p=>({...p,capacidadeBarril:parseFloat(e.target.value)}))} style={inp}/></div>}
            <FormadorPreco
              custo={editando.custoPorUnidade||""}
              margem={editando.margemDesejada||""}
              precoVenda={editando.precoVendaAtual||""}
              consumoPorVenda={editando.consumoPorVenda||1}
              cardapioNomes={editando.cardapioNomes||[]}
              cardapio={cardapio}
              backendUrl={backendUrl}
              onChange={(campo,val)=>setEditando(p=>({...p,[campo]:val}))}
            />
            <div style={{display:"flex",gap:8}}>
              <button onClick={salvarEdicao} disabled={saving} style={{flex:1,background:"linear-gradient(135deg,#7b1a0a,#c0392b)",color:"#fff",border:"none",borderRadius:10,padding:"10px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>{saving?"Salvando...":"💾 Salvar"}</button>
              <button onClick={()=>setEditando(null)} style={{background:"#f0f0f0",color:"#555",border:"none",borderRadius:10,padding:"10px 16px",fontWeight:600,fontSize:13,cursor:"pointer"}}>Cancelar</button>
            </div>
          </div>
        ) : (
          <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:12}}>
              <div>
                <div style={{fontWeight:800,fontSize:18,color:"#1a1a1a"}}>{it.nome}</div>
                <div style={{fontSize:12,color:"#888",marginTop:2}}>{it.tipo==="chopp"?"🍺 Chopp":"📦"} · {it.unidade} · Mín: {qtdBR(it.minimo)} · 🏷️ {categoriaDe(it)}</div>
              </div>
              <div style={{display:"flex",gap:6}}>
                <button onClick={()=>setEditando({...it,cardapioNomes:it.cardapioNomes?.join(", ")||""})} style={{background:"#dbeafe",border:"none",borderRadius:8,padding:"6px 8px",cursor:"pointer",fontSize:14}}>✏️</button>
                <button onClick={()=>deletarItem(it._id)} style={{background:"#fee2e2",border:"none",borderRadius:8,padding:"6px 8px",cursor:"pointer",fontSize:14}}>🗑️</button>
              </div>
            </div>

            {/* Barril de chopp */}
            {pct!==null&&(
              <div style={{marginBottom:14}}>
                <div style={{display:"flex",justifyContent:"space-between",fontSize:13,marginBottom:6}}>
                  <span style={{fontWeight:600}}>🍺 Barril</span>
                  <span style={{fontWeight:800,color:pct<20?"#ef4444":pct<50?"#f59e0b":"#10b981"}}>{qtdNum(it.quantidade).toFixed(1).replace(".", ",")}L / {it.capacidadeBarril}L</span>
                </div>
                <div style={{height:20,background:"#f0f0f0",borderRadius:10,overflow:"hidden",position:"relative"}}>
                  <div style={{height:"100%",width:pct+"%",background:pct<20?"linear-gradient(90deg,#ef4444,#dc2626)":pct<50?"linear-gradient(90deg,#f59e0b,#d97706)":"linear-gradient(90deg,#10b981,#059669)",borderRadius:10,transition:"width 0.6s"}}/>
                  <div style={{position:"absolute",top:0,left:0,right:0,bottom:0,display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:700,color:pct>30?"#fff":"#555"}}>{pct.toFixed(0)}%</div>
                </div>
                {pct<20&&<div style={{fontSize:11,color:"#ef4444",fontWeight:600,marginTop:4}}>⚠️ Barril quase vazio!</div>}
              </div>
            )}

            {/* Quantidade atual */}
            <div style={{display:"flex",gap:10,marginBottom:14}}>
              <Metrica icon="📦" label="Em estoque" valor={qtdBR(it.quantidade)+(it.tipo==="chopp"?" L":" "+it.unidade)} cor={qtdNum(it.quantidade)<=qtdNum(it.minimo)?"#ef4444":"#10b981"}/>
              <Metrica icon="⚠️" label="Mínimo" valor={qtdBR(it.minimo)+" "+it.unidade} cor="#f59e0b"/>
            </div>

            {it.cardapioNomes?.length>0&&(
              <div style={{background:"#f8f7f5",borderRadius:10,padding:"8px 12px",fontSize:12,color:"#555",marginBottom:10}}>
                🔗 Cardápio: <strong>{it.cardapioNomes.join(", ")}</strong>
              </div>
            )}

            {/* Formador de preço */}
            {(it.custoPorUnidade>0||it.margemDesejada>0)&&(
              <FormadorPreco
                custo={it.custoPorUnidade||0}
                margem={it.margemDesejada||0}
                precoVenda={it.precoVendaAtual||0}
                consumoPorVenda={it.consumoPorVenda||1}
                cardapioNomes={it.cardapioNomes||[]}
                cardapio={cardapio}
                backendUrl={backendUrl}
                onChange={(campo,val)=>{
                  // Debounce: antes disparava 1 PUT + 1 GET por tecla digitada.
                  // E parseFloat("R$ 12,50") era NaN -> gravava 0.
                  const valorNum = campo === "margemDesejada" ? parsePct(val) : parseMoedaGlobal(val);
                  if (salvarPrecoTimer.current) clearTimeout(salvarPrecoTimer.current);
                  salvarPrecoTimer.current = setTimeout(async () => {
                    try {
                      const r = await authFetch(backendUrl+`/estoque/${it._id}`,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({[campo]:valorNum})});
                      if (!r.ok) { showMsg("Erro ao salvar preco.","erro"); return; }
                      carregar();
                    } catch { showMsg("Erro de conexao ao salvar preco.","erro"); }
                  }, 700);
                }}
              />
            )}

            <div style={{display:"flex",gap:8}}>
              <button onClick={()=>{setEntradaForm(it);setEntradaQtd("");}} style={{flex:1,background:"linear-gradient(135deg,#065f46,#10b981)",color:"#fff",border:"none",borderRadius:10,padding:"10px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>📥 Entrada</button>
              <button onClick={()=>{setAjusteForm(it);setAjusteQtd(String(qtdNum(it.quantidade)));}} style={{flex:1,background:"linear-gradient(135deg,#1d4ed8,#3b82f6)",color:"#fff",border:"none",borderRadius:10,padding:"10px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>🔧 Ajustar</button>
              <button onClick={()=>setPerdaForm(novaPerda(it))} style={{flex:1,background:"linear-gradient(135deg,#c2410c,#f97316)",color:"#fff",border:"none",borderRadius:10,padding:"10px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>🗑️ Perda</button>
            </div>
            <button onClick={()=>abrirProducao(it)} style={{marginTop:8,width:"100%",background:"#fff",color:"#5b21b6",border:"1.5px solid #c4b5fd",borderRadius:10,padding:"9px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>🔪 {ehEspetoEst(it)?"Produzir (de que foi feito)":"Usar em produção (virou o quê)"}</button>
          </div>
        )}

        {/* Modais de entrada, ajuste e perda */}
        {perdaForm?.fixo===it._id&&formPerda(false)}
        {prodForm?.origem===it._id&&formProducao()}
        {entradaForm&&(
          <div style={{background:"#fff",borderRadius:14,padding:16,border:"1.5px solid #10b981",boxShadow:"0 2px 12px rgba(0,0,0,0.1)"}}>
            <div style={{fontWeight:700,fontSize:14,marginBottom:12}}>📥 Entrada — {entradaForm.nome}</div>
            <div style={{marginBottom:8}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Quantidade ({entradaForm.unidade})</div><input type="number" step="0.1" value={entradaQtd} onChange={e=>setEntradaQtd(e.target.value)} placeholder="Ex: 30" style={inp}/></div>
            <div style={{marginBottom:12}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Motivo</div><input value={entradaMotivo} onChange={e=>setEntradaMotivo(e.target.value)} style={inp}/></div>
            <div style={{display:"flex",gap:8}}>
              <button onClick={darEntrada} disabled={saving} style={{flex:1,background:"linear-gradient(135deg,#065f46,#10b981)",color:"#fff",border:"none",borderRadius:10,padding:"10px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>{saving?"Salvando...":"✅ Confirmar entrada"}</button>
              <button onClick={()=>setEntradaForm(null)} style={{background:"#f0f0f0",color:"#555",border:"none",borderRadius:10,padding:"10px 16px",fontWeight:600,fontSize:13,cursor:"pointer"}}>Cancelar</button>
            </div>
          </div>
        )}
        {ajusteForm&&(
          <div style={{background:"#fff",borderRadius:14,padding:16,border:"1.5px solid #3b82f6",boxShadow:"0 2px 12px rgba(0,0,0,0.1)"}}>
            <div style={{fontWeight:700,fontSize:14,marginBottom:8}}>🔧 Ajuste — {ajusteForm.nome}</div>
            <div style={{fontSize:12,color:"#888",marginBottom:10}}>Estoque atual: <strong>{qtdBR(ajusteForm.quantidade)} {ajusteForm.unidade}</strong>. Informe a quantidade real contada no inventário.</div>
            <div style={{marginBottom:8}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Quantidade real ({ajusteForm.unidade})</div><input type="number" step="0.1" value={ajusteQtd} onChange={e=>setAjusteQtd(e.target.value)} style={inp}/></div>
            <div style={{marginBottom:12}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Motivo</div><input value={ajusteMotivo} onChange={e=>setAjusteMotivo(e.target.value)} style={inp}/></div>
            <div style={{display:"flex",gap:8}}>
              <button onClick={darAjuste} disabled={saving} style={{flex:1,background:"linear-gradient(135deg,#1d4ed8,#3b82f6)",color:"#fff",border:"none",borderRadius:10,padding:"10px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>{saving?"Salvando...":"✅ Confirmar ajuste"}</button>
              <button onClick={()=>setAjusteForm(null)} style={{background:"#f0f0f0",color:"#555",border:"none",borderRadius:10,padding:"10px 16px",fontWeight:600,fontSize:13,cursor:"pointer"}}>Cancelar</button>
            </div>
          </div>
        )}

        {/* Histórico de movimentações */}
        <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
          <div style={{fontSize:13,fontWeight:700,color:"#333",marginBottom:12}}>📋 Histórico de movimentações</div>
          {movs.length===0?(
            <div style={{textAlign:"center",padding:"20px 0",color:"#ccc",fontSize:13}}>Nenhuma movimentação ainda</div>
          ):movs.map((m,i)=>{
            const ehProd = !!m.producaoId;
            const cor = ehProd?"#7c3aed":m.tipo==="entrada"?"#10b981":m.tipo==="ajuste"?"#3b82f6":m.tipo==="perda"?"#f97316":"#ef4444";
            const icon = ehProd?"🔪":m.tipo==="entrada"?"📥":m.tipo==="ajuste"?"🔧":m.tipo==="perda"?"🗑️":"📤";
            const sinal = m.tipo==="entrada"?"+":m.tipo==="ajuste"?(m.quantidade>=0?"+":""):"−";
            // não exclui baixas automáticas de venda; produção se desfaz inteira na aba Produção
            const podeExcluir = m.tipo !== "saida" && !ehProd && !String(m.vendaId || "").startsWith("rodada:");
            return(
              <div key={i} style={{display:"flex",alignItems:"center",gap:10,padding:"8px 0",borderBottom:"1px dashed #f0f0f0"}}>
                <div style={{width:32,height:32,borderRadius:"50%",background:cor+"20",display:"flex",alignItems:"center",justifyContent:"center",fontSize:14,flexShrink:0}}>{icon}</div>
                <div style={{flex:1}}>
                  <div style={{fontSize:13,fontWeight:600,color:"#1a1a1a"}}>{m.tipo==="perda"?"Perda: ":""}{m.motivo||m.tipo}{m.tipo==="perda"&&m.descricao&&<span style={{fontWeight:400,color:"#666"}}> — {m.descricao}</span>}</div>
                  <div style={{fontSize:11,color:"#aaa"}}>{new Date(m.horario).toLocaleString("pt-BR",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"})}</div>
                </div>
                <div style={{fontWeight:800,fontSize:14,color:cor,marginRight:4}}>{sinal}{Math.abs(m.quantidade).toFixed(m.quantidade%1===0?0:1)} {it.unidade}</div>
                {podeExcluir&&(
                  <button onClick={async()=>{
                    if(!window.confirm(`Excluir esta movimentação? A quantidade no estoque será revertida.`)) return;
                    try {
                      const r = await authFetch(backendUrl+`/estoque/movimentacoes/${m._id}`,{method:"DELETE"});
                      if(r.ok){ await carregar(); await carregarMovs(it._id); showMsg("✅ Movimentação excluída e estoque revertido."); }
                      else showMsg("❌ Erro ao excluir.","erro");
                    } catch { showMsg("❌ Erro de conexão.","erro"); }
                  }} style={{background:"#fee2e2",border:"none",borderRadius:7,padding:"4px 7px",cursor:"pointer",fontSize:13,flexShrink:0}}>🗑️</button>
                )}
              </div>
            );
          })}
        </div>
        {msg&&<div onClick={()=>setMsg(null)} style={{position:"fixed",left:12,right:12,bottom:84,zIndex:9999,maxWidth:560,margin:"0 auto",padding:"12px 16px",borderRadius:12,background:msg.tipo==="ok"?"#065f46":"#991b1b",color:"#fff",fontSize:14,fontWeight:700,boxShadow:"0 8px 24px rgba(0,0,0,0.25)",lineHeight:1.4}}>{msg.texto}</div>}
      </div>
    );
  }

  // ── PAINEL PRINCIPAL
  return (
    <div style={{padding:"16px 14px",display:"flex",flexDirection:"column",gap:14}}>
      <datalist id="sugestoes-cat-estoque">{sugestoesCat.map(c=><option key={c} value={c}/>)}</datalist>
      {/* Sub-abas */}
      <div style={{display:"flex",gap:6}}>
        {[["painel","📦 Estoque"],["producao","🔪 Produção"],["perdas","🗑️ Perdas"],["consumo","📊 Consumo"]].map(([k,l])=>(
          <button key={k} onClick={()=>setSubAba(k)} style={{flex:1,minWidth:0,padding:"9px 2px",borderRadius:10,border:"none",background:subAba===k?"#7b1a0a":"#f0f0f0",color:subAba===k?"#fff":"#666",fontWeight:subAba===k?700:500,fontSize:12,cursor:"pointer",whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{l}</button>
        ))}
      </div>

      {subAba==="painel"&&<>
        {/* Alertas críticos */}
        {criticos.length>0&&(
          <div style={{background:"#fee2e2",border:"1.5px solid #ef4444",borderRadius:14,padding:"12px 14px"}}>
            <div style={{fontWeight:700,fontSize:13,color:"#991b1b",marginBottom:6}}>🚨 Estoque crítico!</div>
            {criticos.map(i=>(
              <div key={i._id} onClick={()=>setSelItem(i)} style={{fontSize:12,color:"#991b1b",cursor:"pointer",padding:"3px 0",display:"flex",justifyContent:"space-between"}}>
                <span>⚠️ {i.nome}</span>
                <span style={{fontWeight:700}}>{qtdBR(i.quantidade)} {i.unidade} (mín: {qtdBR(i.minimo)})</span>
              </div>
            ))}
          </div>
        )}

        {/* Métricas */}
        <div style={{display:"flex",gap:10}}>
          <Metrica icon="📦" label="Itens cadastrados" valor={itens.length} cor="#7b1a0a"/>
          <Metrica icon="🚨" label="Estoque crítico" valor={criticos.length} cor={criticos.length>0?"#ef4444":"#10b981"}/>
          <Metrica icon="🍺" label="Barris de chopp" valor={itens.filter(i=>i.tipo==="chopp").length} cor="#f59e0b"/>
        </div>

        <button onClick={()=>setNovoForm(true)} style={{background:"linear-gradient(135deg,#7b1a0a,#c0392b)",color:"#fff",border:"none",borderRadius:12,padding:"12px 0",fontWeight:700,fontSize:14,cursor:"pointer"}}>+ Cadastrar item no estoque</button>
        {itens.length>0&&!perdaForm&&(
          <button onClick={()=>setPerdaForm(novaPerda())} style={{background:"#fff",color:"#c2410c",border:"1.5px solid #fdba74",borderRadius:12,padding:"11px 0",fontWeight:700,fontSize:14,cursor:"pointer"}}>🗑️ Lançar perda (caiu, queimou, estragou)</button>
        )}
        {perdaForm&&formPerda(true)}
        {itens.length>1&&!prodForm&&(
          <button onClick={()=>abrirProducao(null)} style={{background:"#fff",color:"#5b21b6",border:"1.5px solid #c4b5fd",borderRadius:12,padding:"11px 0",fontWeight:700,fontSize:14,cursor:"pointer"}}>🔪 Lançar produção (frango → espetos)</button>
        )}
        {prodForm&&!prodForm.origem&&formProducao()}

        {novoForm&&(
          <div style={{background:"#fff",borderRadius:14,padding:16,border:"1.5px solid #7b1a0a",boxShadow:"0 2px 12px rgba(0,0,0,0.1)"}}>
            <div style={{fontWeight:700,fontSize:14,marginBottom:12}}>📦 Novo item</div>
            <div style={{marginBottom:8}}>
              <div style={{fontSize:11,color:"#888",marginBottom:3}}>Nome * <span style={{color:"#bbb"}}>(selecione do cardápio ou digite)</span></div>
              <CardapioDropdown
                cardapio={cardapio}
                valor={novo.cardapioNomes}
                onChange={lista=>{
                  const nomeAuto = lista.length>=1 ? lista[0] : novo.nome;
                  const eChopp = lista.some(n=>n.toLowerCase().includes("chopp"));
                  const itemCard = cardapio.find(i=>i.nome===lista[0]);
                  setNovo(p=>({
                    ...p,
                    cardapioNomes: lista.join(", "),
                    nome: nomeAuto || p.nome,
                    tipo: eChopp ? "chopp" : "normal",
                    unidade: eChopp ? "litros" : p.unidade,
                    consumoPorVenda: eChopp ? "0.4" : p.consumoPorVenda,
                    precoVendaAtual: itemCard?.preco ? mascaraMoeda(String(Math.round(itemCard.preco*100))) : p.precoVendaAtual,
                  }));
                }}
                nomeManual={novo.nome}
                onNomeManual={v=>{
                  const eChopp = v.toLowerCase().includes("chopp");
                  setNovo(p=>({
                    ...p, nome:v,
                    tipo: eChopp ? "chopp" : "normal",
                    unidade: eChopp ? "litros" : (p.tipo==="chopp" ? "un" : p.unidade),
                    consumoPorVenda: eChopp ? "0.4" : (p.tipo==="chopp" ? "1" : p.consumoPorVenda),
                  }));
                }}
              />
              {novo.tipo==="chopp"&&(
                <div style={{marginTop:6,background:"#fef3c7",borderRadius:8,padding:"6px 10px",fontSize:11,color:"#92400e",display:"flex",alignItems:"center",gap:6}}>
                  🍺 Modo chopp ativado — consumo por caneca (400ml = 0.4L)
                </div>
              )}
            </div>
            <div style={{display:"flex",gap:8,marginBottom:8}}>
              {novo.tipo==="chopp" ? (<>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"#888",marginBottom:3}}>Qtd. de barris</div>
                  <input type="number" min="0" step="1" value={novo.quantidade} onChange={e=>{
                    const barris = parseFloat(e.target.value)||0;
                    const cap = parseFloat(novo.capacidadeBarril)||0;
                    setNovo(p=>({...p, quantidade: cap>0 ? String(barris*cap) : e.target.value, _barris: e.target.value}));
                  }} placeholder="Ex: 2" style={inp}/>
                </div>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"#888",marginBottom:3}}>Capacidade do barril (litros)</div>
                  <select value={novo.capacidadeBarril} onChange={e=>{
                    const cap = parseFloat(e.target.value)||0;
                    const barris = parseFloat(novo._barris)||0;
                    setNovo(p=>({...p, capacidadeBarril: e.target.value, quantidade: barris>0 ? String(barris*cap) : p.quantidade}));
                  }} style={inp}>
                    <option value="">Selecione</option>
                    <option value="30">30 litros</option>
                    <option value="50">50 litros</option>
                  </select>
                </div>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"#888",marginBottom:3}}>Estoque mínimo (litros)</div>
                  <input type="number" step="0.1" value={novo.minimo} onChange={e=>setNovo(p=>({...p,minimo:e.target.value}))} placeholder="Ex: 5" style={inp}/>
                </div>
              </>) : (<>
                <div style={{flex:1}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Unidade</div><input value={novo.unidade} onChange={e=>setNovo(p=>({...p,unidade:e.target.value}))} placeholder="un / litros / kg" style={inp}/></div>
                <div style={{flex:1}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Qtd. inicial</div><input type="number" step="0.1" value={novo.quantidade} onChange={e=>setNovo(p=>({...p,quantidade:e.target.value}))} placeholder="0" style={inp}/></div>
                <div style={{flex:1}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Estoque mínimo</div><input type="number" step="0.1" value={novo.minimo} onChange={e=>setNovo(p=>({...p,minimo:e.target.value}))} placeholder="0" style={inp}/></div>
              </>)}
            </div>
            {novo.tipo==="chopp"&&novo.capacidadeBarril&&novo._barris&&(
              <div style={{background:"#d1fae5",borderRadius:8,padding:"6px 10px",fontSize:12,color:"#065f46",marginBottom:8,fontWeight:600}}>
                📊 Total em estoque: {parseFloat(novo._barris||0)*parseFloat(novo.capacidadeBarril||0)} litros
              </div>
            )}
            <div style={{marginBottom:8}}>
              <div style={{fontSize:11,color:"#888",marginBottom:3}}>Categoria {categoriaDoCardapio({cardapioNomes:String(novo.cardapioNomes||"").split(",").map(s=>s.trim()).filter(Boolean)})&&<span style={{color:"#1d4ed8"}}>(vazio = {categoriaDoCardapio({cardapioNomes:String(novo.cardapioNomes||"").split(",").map(s=>s.trim()).filter(Boolean)})}, a do cardápio)</span>}</div>
              <input list="sugestoes-cat-estoque" value={novo.categoria||""} onChange={e=>setNovo(p=>({...p,categoria:e.target.value}))}
                placeholder={categoriaDoCardapio({cardapioNomes:String(novo.cardapioNomes||"").split(",").map(s=>s.trim()).filter(Boolean)}) || "Ex.: Insumos, Carnes, Bebidas"} maxLength={40} style={inp}/>
            </div>
            <div style={{display:"flex",gap:8,marginBottom:8}}>
              <div style={{flex:2}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Consumo por venda {novo.tipo==="chopp"&&<span style={{color:"#92400e"}}>(litros por caneca)</span>}</div><input type="number" step="0.1" value={novo.consumoPorVenda} onChange={e=>setNovo(p=>({...p,consumoPorVenda:e.target.value}))} placeholder={novo.tipo==="chopp"?"0.4":"1"} style={inp}/></div>
              <div style={{flex:1}}><div style={{fontSize:11,color:"#888",marginBottom:3}}>Tel. alerta</div><input value={novo.alertaTelefone} onChange={e=>setNovo(p=>({...p,alertaTelefone:e.target.value}))} placeholder="5511..." style={inp}/></div>
            </div>
            <FormadorPreco
              custo={novo.custoPorUnidade}
              margem={novo.margemDesejada}
              precoVenda={novo.precoVendaAtual}
              consumoPorVenda={novo.consumoPorVenda}
              cardapioNomes={novo.cardapioNomes}
              cardapio={cardapio}
              backendUrl={backendUrl}
              onChange={(campo, val)=>setNovo(p=>({...p,[campo]:val}))}
            />
            <div style={{display:"flex",gap:8}}>
              <button onClick={criarItem} disabled={saving} style={{flex:1,background:"linear-gradient(135deg,#7b1a0a,#c0392b)",color:"#fff",border:"none",borderRadius:10,padding:"10px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>{saving?"Salvando...":"✅ Cadastrar"}</button>
              <button onClick={()=>setNovoForm(false)} style={{background:"#f0f0f0",color:"#555",border:"none",borderRadius:10,padding:"10px 16px",fontWeight:600,fontSize:13,cursor:"pointer"}}>Cancelar</button>
            </div>
          </div>
        )}

        {/* Busca e categorias */}
        {itens.length>0&&(
          <>
            <div style={{background:"#fff",borderRadius:12,padding:"9px 14px",boxShadow:"0 2px 8px rgba(0,0,0,0.07)",display:"flex",alignItems:"center",gap:8}}>
              <span>🔍</span>
              <input value={buscaEst} onChange={e=>setBuscaEst(e.target.value)} placeholder="Buscar item do estoque..." style={{border:"none",outline:"none",flex:1,fontSize:13,background:"transparent"}}/>
              {buscaEst&&<span onClick={()=>setBuscaEst("")} style={{cursor:"pointer",color:"#aaa",fontSize:16}}>×</span>}
            </div>
            <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
              {catsEstoque.map(cat=>{
                const n = cat==="todos" ? itens.length : itens.filter(i=>categoriaDe(i)===cat).length;
                const crit = cat==="todos" ? criticos.length : criticos.filter(i=>categoriaDe(i)===cat).length;
                const ativo = filtroCat===cat;
                return (
                  <button key={cat} onClick={()=>setFiltroCat(cat)} style={{whiteSpace:"nowrap",padding:"6px 12px",borderRadius:20,border:"none",cursor:"pointer",fontSize:12,fontWeight:ativo?700:500,background:ativo?"#7b1a0a":"#f0f0f0",color:ativo?"#fff":"#555"}}>
                    {cat==="todos"?"📋 Todos":cat} <span style={{opacity:0.7}}>{n}</span>{crit>0&&<span style={{marginLeft:4,color:ativo?"#fecaca":"#ef4444",fontWeight:800}}>· {crit}⚠️</span>}
                  </button>
                );
              })}
            </div>
          </>
        )}

        {/* Lista de itens, agrupada por categoria */}
        {itens.length===0?(
          <div style={{textAlign:"center",padding:"40px 0",color:"#ccc"}}><div style={{fontSize:40,marginBottom:8}}>📦</div><div>Nenhum item cadastrado ainda</div></div>
        ):grupos.length===0?(
          <div style={{textAlign:"center",padding:"24px 0",color:"#aaa",fontSize:13}}>Nenhum item encontrado{buscaEst?` para "${buscaEst}"`:""}.</div>
        ):grupos.map(g=>(
          <div key={g.cat} style={{display:"flex",flexDirection:"column",gap:8}}>
            <div style={{display:"flex",alignItems:"baseline",justifyContent:"space-between",padding:"4px 2px 0",borderBottom:"2px solid #7b1a0a22"}}>
              <div style={{fontWeight:800,fontSize:14,color:"#7b1a0a"}}>{g.cat}</div>
              <div style={{fontSize:11,color:"#888"}}>{g.itens.length} {g.itens.length===1?"item":"itens"}{g.itens.some(i=>qtdNum(i.quantidade)<=qtdNum(i.minimo))&&<span style={{color:"#ef4444",fontWeight:700}}> · {g.itens.filter(i=>qtdNum(i.quantidade)<=qtdNum(i.minimo)).length} crítico(s)</span>}</div>
            </div>
            {g.itens.map(it=>{
          const pct = pctBarril(it);
          const critico = qtdNum(it.quantidade)<=qtdNum(it.minimo);
          return(
            <div key={it._id} onClick={()=>setSelItem(it)} style={{background:"#fff",borderRadius:14,padding:14,boxShadow:"0 2px 10px rgba(0,0,0,0.07)",cursor:"pointer",border:`1.5px solid ${critico?"#ef4444":"transparent"}`}}>
              <div style={{display:"flex",alignItems:"center",gap:12}}>
                <div style={{width:42,height:42,borderRadius:10,background:critico?"#fee2e2":it.tipo==="chopp"?"#fef3c7":"#f0f0f0",display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,flexShrink:0}}>
                  {it.tipo==="chopp"?"🍺":"📦"}
                </div>
                <div style={{flex:1}}>
                  <div style={{fontWeight:700,fontSize:14,color:"#1a1a1a"}}>{it.nome}</div>
                  <div style={{fontSize:11,color:"#888",marginTop:1}}>{it.cardapioNomes?.length>0?`🔗 ${it.cardapioNomes.join(", ")}`:"Sem vínculo com cardápio"}</div>
                </div>
                <div style={{textAlign:"right"}}>
                  <div style={{fontWeight:800,fontSize:15,color:critico?"#ef4444":it.tipo==="chopp"?"#d97706":"#10b981"}}>{qtdBR(it.quantidade)}{it.tipo==="chopp"?`L`:` ${it.unidade}`}</div>
                  <div style={{fontSize:10,color:"#aaa"}}>mín: {qtdBR(it.minimo)}</div>
                  {critico&&<div style={{fontSize:9,fontWeight:700,color:"#ef4444"}}>⚠️ CRÍTICO</div>}
                </div>
              </div>
              {pct!==null&&(
                <div style={{marginTop:8}}>
                  <div style={{height:6,background:"#f0f0f0",borderRadius:3}}>
                    <div style={{height:"100%",width:pct+"%",background:pct<20?"#ef4444":pct<50?"#f59e0b":"#10b981",borderRadius:3,transition:"width 0.6s"}}/>
                  </div>
                  <div style={{fontSize:9,color:"#aaa",marginTop:2,textAlign:"right"}}>{pct.toFixed(0)}% do barril</div>
                </div>
              )}
            </div>
          );
            })}
          </div>
        ))}
      </>}

      {/* PRODUÇÃO */}
      {subAba==="producao"&&(
        <div style={{display:"flex",flexDirection:"column",gap:12}}>
          <div style={{display:"flex",gap:6,background:"#fff",borderRadius:12,padding:5,boxShadow:"0 2px 8px rgba(0,0,0,0.07)"}}>
            {[["semana","Semana"],["mes","Mês"],["ano","Ano"]].map(([k,l])=>(
              <button key={k} onClick={()=>setModoProd(k)} style={{flex:1,padding:"8px 0",borderRadius:8,border:"none",background:modoProd===k?"#7b1a0a":"transparent",color:modoProd===k?"#fff":"#888",fontWeight:700,fontSize:13,cursor:"pointer"}}>{l}</button>
            ))}
          </div>
          <NavPeriodo modo={modoProd} ref_={refProd} setRef={setRefProd} />
          {!prodForm&&itens.length>1&&(
            <button onClick={()=>abrirProducao(null)} style={{background:"linear-gradient(135deg,#5b21b6,#8b5cf6)",color:"#fff",border:"none",borderRadius:12,padding:"11px 0",fontWeight:700,fontSize:14,cursor:"pointer"}}>🔪 Lançar produção</button>
          )}
          {prodForm&&!prodForm.origem&&formProducao()}
          {!relProd?<div style={{color:"#888",fontSize:13,textAlign:"center"}}>Carregando...</div>:(
            <>
              <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
                <Metrica icon="🔪" label="Produções" valor={relProd.lancamentos} cor="#7c3aed"/>
                <Metrica icon="💰" label="Custo dos ingredientes" valor={fmtBR(relProd.custoTotal)} cor="#065f46"/>
              </div>
              {relProd.lancamentos===0?(
                <div style={{textAlign:"center",padding:"30px 0",color:"#aaa",fontSize:13}}>Nenhuma produção lançada {modoProd==="semana"?"nesta semana":modoProd==="ano"?"neste ano":"neste mês"}.</div>
              ):(
                <>
                  <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
                    <div style={{fontSize:13,fontWeight:700,color:"#333",marginBottom:4}}>Por produto e rendimento</div>
                    <div style={{fontSize:11,color:"#888",marginBottom:8}}>Quanto rendeu cada ingrediente. Se um dia render menos, pode ser espeto maior, desperdício ou sumiço.</div>
                    {relProd.porProduto.map(pp=>(
                      <div key={pp.estoqueId} style={{padding:"8px 0",borderBottom:"1px solid #f3f3f3"}}>
                        <div style={{display:"flex",justifyContent:"space-between",gap:8,fontSize:13}}>
                          <span style={{fontWeight:700,color:"#333"}}>{pp.nome} <span style={{color:"#aaa",fontWeight:400}}>· {pp.vezes}x</span></span>
                          <span style={{whiteSpace:"nowrap"}}><strong style={{color:"#5b21b6"}}>+{fmtQ(pp.quantidade)} {pp.unidade}</strong>{pp.custoMedio!=null&&<span style={{color:"#888",marginLeft:8}}>{fmtBR(pp.custoMedio)} cada</span>}</span>
                        </div>
                        {pp.insumos.map(ii=>(
                          <div key={ii.estoqueId} style={{fontSize:11.5,color:"#666",marginTop:2}}>
                            {ii.nome}: {fmtQ(ii.usado)} {ii.unidade} usados{ii.rendimento!=null&&<> · <strong style={{color:"#333"}}>{String(ii.rendimento).replace(".",",")} {pp.unidade} por {ii.unidade}</strong></>}{ii.porUnidade!=null&&ii.unidade==="kg"&&<> ({Math.round(ii.porUnidade*1000)} g cada)</>}
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                  <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
                    <div style={{fontSize:13,fontWeight:700,color:"#333",marginBottom:10}}>Todas as produções</div>
                    {relProd.lista.map(pr=>(
                      <div key={pr._id} style={{display:"flex",alignItems:"center",gap:8,padding:"7px 0",borderBottom:"1px solid #f5f5f5",fontSize:12.5}}>
                        <div style={{flex:1,minWidth:0}}>
                          <div style={{fontWeight:600,color:"#333"}}>{pr.produto.nome} <span style={{color:"#5b21b6"}}>+{fmtQ(pr.produto.quantidade)} {pr.produto.unidade}</span></div>
                          <div style={{color:"#555",fontSize:11.5}}>com {(pr.insumos||[]).map(i=>`${fmtQ(i.quantidade)} ${i.unidade} de ${i.nome}`).join(" + ")}</div>
                          <div style={{color:"#888",fontSize:11}}>{new Date(pr.data).toLocaleString("pt-BR",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"})}{pr.custoTotal>0?` · ${fmtBR(pr.custoTotal)}`:""}{pr.produto.custoUnitario!=null?` (${fmtBR(pr.produto.custoUnitario)} cada)`:""}</div>
                          {pr.semCusto?.length>0&&<div style={{color:"#92400e",fontSize:11}}>⚠️ sem custo: {pr.semCusto.join(", ")}</div>}
                          {pr.observacao&&<div style={{color:"#555",fontSize:11.5,fontStyle:"italic",marginTop:1}}>“{pr.observacao}”</div>}
                        </div>
                        <button onClick={()=>desfazerProducao(pr)} title="Desfazer" style={{background:"#ede9fe",border:"none",borderRadius:7,padding:"5px 8px",cursor:"pointer",fontSize:13,flexShrink:0}}>↩️</button>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* PERDAS DO MÊS */}
      {subAba==="perdas"&&(
        <div style={{display:"flex",flexDirection:"column",gap:12}}>
          <div style={{display:"flex",gap:6,background:"#fff",borderRadius:12,padding:5,boxShadow:"0 2px 8px rgba(0,0,0,0.07)"}}>
            {[["semana","Semana"],["mes","Mês"],["ano","Ano"]].map(([k,l])=>(
              <button key={k} onClick={()=>setModoPerdas(k)} style={{flex:1,padding:"8px 0",borderRadius:8,border:"none",background:modoPerdas===k?"#7b1a0a":"transparent",color:modoPerdas===k?"#fff":"#888",fontWeight:700,fontSize:13,cursor:"pointer"}}>{l}</button>
            ))}
          </div>
          <NavPeriodo modo={modoPerdas} ref_={refPerdas} setRef={setRefPerdas} />
          {!perdaForm&&itens.length>0&&(
            <button onClick={()=>setPerdaForm(novaPerda())} style={{background:"linear-gradient(135deg,#c2410c,#f97316)",color:"#fff",border:"none",borderRadius:12,padding:"11px 0",fontWeight:700,fontSize:14,cursor:"pointer"}}>🗑️ Lançar perda</button>
          )}
          {perdaForm&&formPerda(true)}
          {!relPerdas?<div style={{color:"#888",fontSize:13,textAlign:"center"}}>Carregando...</div>:(
            <>
              <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
                <Metrica icon="🗑️" label="Lançamentos" valor={relPerdas.lancamentos} cor="#f97316"/>
                <Metrica icon="💸" label="Custo perdido" valor={fmtBR(relPerdas.custoTotal)} sub={relPerdas.semCusto>0?`${relPerdas.semCusto} sem custo cadastrado`:null} cor="#ef4444"/>
              </div>
              {relPerdas.lancamentos===0?(
                <div style={{textAlign:"center",padding:"30px 0",color:"#aaa",fontSize:13}}>Nenhuma perda lançada {modoPerdas==="semana"?"nesta semana":modoPerdas==="ano"?"neste ano":"neste mês"}. 👏</div>
              ):(
                <>
                  {relPerdas.porPeriodo?.length>0&&(
                    <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
                      <div style={{fontSize:13,fontWeight:700,color:"#333",marginBottom:10}}>{relPerdas.agrupar==="mes"?"Mês a mês":"Dia a dia"}</div>
                      {relPerdas.porPeriodo.map(pp=>{
                        const max = Math.max(...relPerdas.porPeriodo.map(x=>x.lancamentos),1);
                        const rotulo = relPerdas.agrupar==="mes" ? rotuloMes(pp.periodo) : `${fmtDataBR(pp.periodo)} (${["dom","seg","ter","qua","qui","sex","sáb"][new Date(pp.periodo+"T12:00:00").getDay()]})`;
                        return (
                          <div key={pp.periodo} style={{marginBottom:8}}>
                            <div style={{display:"flex",justifyContent:"space-between",fontSize:12.5,marginBottom:3}}>
                              <span style={{color:"#333",fontWeight:600}}>{rotulo}</span>
                              <span style={{color:"#555"}}>{pp.lancamentos} {pp.lancamentos===1?"perda":"perdas"}{pp.custo>0?` · ${fmtBR(pp.custo)}`:""}</span>
                            </div>
                            <div style={{height:6,background:"#f0f0f0",borderRadius:3}}><div style={{height:"100%",width:(pp.lancamentos/max)*100+"%",background:"linear-gradient(90deg,#fb923c,#c2410c)",borderRadius:3}}/></div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
                    <div style={{fontSize:13,fontWeight:700,color:"#333",marginBottom:10}}>Por item</div>
                    {relPerdas.porItem.map(i=>(
                      <div key={i.estoqueId} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"7px 0",borderBottom:"1px solid #f5f5f5",fontSize:13}}>
                        <span style={{fontWeight:600,color:"#333"}}>{i.nome} <span style={{color:"#aaa",fontWeight:400}}>· {i.vezes}x</span></span>
                        <span><strong style={{color:"#c2410c"}}>{String(Math.round(i.quantidade*100)/100).replace(".",",")} {i.unidade}</strong>{i.custo>0&&<span style={{color:"#888",marginLeft:8}}>{fmtBR(i.custo)}</span>}</span>
                      </div>
                    ))}
                  </div>
                  <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
                    <div style={{fontSize:13,fontWeight:700,color:"#333",marginBottom:10}}>Por motivo</div>
                    {relPerdas.porMotivo.map(m=>(
                      <div key={m.motivo} style={{display:"flex",justifyContent:"space-between",padding:"6px 0",borderBottom:"1px solid #f5f5f5",fontSize:13}}>
                        <span style={{color:"#333"}}>{m.motivo}</span>
                        <span style={{color:"#555"}}>{m.vezes} {m.vezes===1?"vez":"vezes"}{m.custo>0?` · ${fmtBR(m.custo)}`:""}</span>
                      </div>
                    ))}
                  </div>
                  <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
                    <div style={{fontSize:13,fontWeight:700,color:"#333",marginBottom:10}}>Todos os lançamentos</div>
                    {relPerdas.lista.map(m=>(
                      <div key={m._id} style={{display:"flex",alignItems:"center",gap:8,padding:"7px 0",borderBottom:"1px solid #f5f5f5",fontSize:12.5}}>
                        <div style={{flex:1,minWidth:0}}>
                          <div style={{fontWeight:600,color:"#333"}}>{m.nome} <span style={{color:"#c2410c"}}>−{String(m.quantidade).replace(".",",")} {m.unidade}</span></div>
                          <div style={{color:"#888",fontSize:11}}>{m.motivo} · {new Date(m.horario).toLocaleString("pt-BR",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"})}{m.custo>0?` · ${fmtBR(m.custo)}`:""}</div>
                          {m.descricao&&<div style={{color:"#555",fontSize:11.5,fontStyle:"italic",marginTop:1}}>“{m.descricao}”</div>}
                        </div>
                        <button onClick={async()=>{
                          if(!window.confirm(`Desfazer a perda de ${m.quantidade} ${m.unidade} de ${m.nome}? A quantidade volta para o estoque.`)) return;
                          try {
                            const r = await authFetch(backendUrl+`/estoque/movimentacoes/${m._id}`,{method:"DELETE"});
                            if(r.ok){ showMsg("Perda desfeita, quantidade devolvida."); carregar(); carregarPerdas(); }
                            else showMsg("Não foi possível desfazer.","erro");
                          } catch { showMsg("Erro de conexão.","erro"); }
                        }} title="Desfazer" style={{background:"#fee2e2",border:"none",borderRadius:7,padding:"5px 8px",cursor:"pointer",fontSize:13,flexShrink:0}}>↩️</button>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* RELATÓRIO DE CONSUMO */}
      {subAba==="consumo"&&(
        <div style={{display:"flex",flexDirection:"column",gap:12}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <div style={{fontSize:13,fontWeight:700,color:"#333"}}>📊 Consumo por item</div>
            <button onClick={carregarConsumo} style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"6px 12px",fontSize:12,fontWeight:600,cursor:"pointer",color:"#555"}}>↻ Atualizar</button>
          </div>
          {relConsumo.length===0?(
            <div style={{textAlign:"center",padding:"40px 0",color:"#ccc"}}><div style={{fontSize:36,marginBottom:8}}>📊</div><div>Nenhum dado de consumo ainda</div></div>
          ):(
            <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
              {relConsumo.map((r,i)=>(
                <div key={r.nome} style={{marginBottom:14,paddingBottom:14,borderBottom:i<relConsumo.length-1?"1px dashed #f0f0f0":"none"}}>
                  <div style={{display:"flex",justifyContent:"space-between",fontSize:13,marginBottom:5}}>
                    <span style={{fontWeight:i<3?700:400}}>{["🥇","🥈","🥉"][i]||"  "} {r.nome}</span>
                    <span style={{fontWeight:700,color:"#7b1a0a"}}>{r.total.toFixed(r.total%1===0?0:1)} un.</span>
                  </div>
                  <div style={{height:6,background:"#f0f0f0",borderRadius:3}}>
                    <div style={{height:"100%",width:(relConsumo[0].total>0?(r.total/relConsumo[0].total)*100:0)+"%",background:i===0?"linear-gradient(90deg,#f59e0b,#d97706)":"linear-gradient(90deg,#c0392b,#7b1a0a)",borderRadius:3}}/>
                  </div>
                  <div style={{fontSize:10,color:"#aaa",marginTop:2}}>{r.movs} movimentaç{r.movs===1?"ão":"ões"}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {msg&&<div onClick={()=>setMsg(null)} style={{position:"fixed",left:12,right:12,bottom:84,zIndex:9999,maxWidth:560,margin:"0 auto",padding:"12px 16px",borderRadius:12,background:msg.tipo==="ok"?"#065f46":"#991b1b",color:"#fff",fontSize:14,fontWeight:700,boxShadow:"0 8px 24px rgba(0,0,0,0.25)",lineHeight:1.4}}>{msg.texto}</div>}
    </div>
  );
}

// ── RESET DE DADOS ────────────────────────────────────────────
function ResetDados({ backendUrl }) {
  const [etapa, setEtapa] = useState(0); // 0=botão, 1=aviso, 2=confirmação
  const [digitado, setDigitado] = useState("");
  const [loading, setLoading] = useState(false);
  const [resultado, setResultado] = useState(null);
  const SENHA = "LIMPAR TUDO";

  async function confirmarReset() {
    if (digitado !== SENHA) return;
    setLoading(true);
    try {
      const r = await authFetch(backendUrl +"/reset/dados-teste", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmar: "CONFIRMAR_RESET" }),
      });
      const data = await r.json();
      if (!r.ok) { setResultado({ erro: data.erro }); return; }
      setResultado(data);
      setEtapa(0); setDigitado("");
    } catch { setResultado({ erro: "Erro de conexão." }); }
    setLoading(false);
  }

  if (resultado) return (
    <div style={{ background: resultado.erro ? "#fee2e2" : "#d1fae5", borderRadius: 14, padding: 16, border: `1.5px solid ${resultado.erro ? "#ef4444" : "#10b981"}` }}>
      {resultado.erro
        ? <><div style={{ fontWeight: 700, fontSize: 14, color: "#991b1b", marginBottom: 4 }}>❌ {resultado.erro}</div></>
        : <>
          <div style={{ fontWeight: 700, fontSize: 14, color: "#065f46", marginBottom: 8 }}>✅ Dados de teste removidos com sucesso!</div>
          <div style={{ fontSize: 12, color: "#065f46" }}>
            {Object.entries(resultado.apagados||{}).map(([k,v])=>(
              <div key={k}>• {v} {k} removidos</div>
            ))}
          </div>
          <div style={{ fontSize: 11, color: "#065f46", marginTop: 6, fontStyle: "italic" }}>Mantidos: {resultado.mantidos}</div>
        </>
      }
      <button onClick={()=>setResultado(null)} style={{ marginTop: 10, background: "#fff", border: "none", borderRadius: 8, padding: "6px 14px", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>Fechar</button>
    </div>
  );

  return (
    <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", border: "1.5px solid #fee2e2" }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "#991b1b", marginBottom: 6 }}>🗑️ Zerar dados de teste</div>
      <div style={{ fontSize: 12, color: "#888", marginBottom: 12 }}>
        Remove todos os pedidos, vendas e histórico gerados durante os testes. Mantém cardápio, configurações, garçons, cupons e estoque.
      </div>

      {etapa === 0 && (
        <button onClick={() => setEtapa(1)} style={{ background: "#fee2e2", color: "#991b1b", border: "1.5px solid #ef4444", borderRadius: 10, padding: "9px 18px", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
          🗑️ Iniciar limpeza
        </button>
      )}

      {etapa === 1 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ background: "#fef3c7", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#92400e", fontWeight: 600 }}>
            ⚠️ Esta ação não pode ser desfeita. Todos os dados de teste serão permanentemente removidos.
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={() => setEtapa(2)} style={{ flex: 1, background: "#ef4444", color: "#fff", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>Entendi, continuar</button>
            <button onClick={() => setEtapa(0)} style={{ flex: 1, background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
          </div>
        </div>
      )}

      {etapa === 2 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ fontSize: 12, color: "#888" }}>Digite <strong style={{ color: "#ef4444" }}>{SENHA}</strong> para confirmar:</div>
          <input value={digitado} onChange={e => setDigitado(e.target.value)} placeholder={SENHA} style={{ width: "100%", padding: "9px 12px", border: `1.5px solid ${digitado === SENHA ? "#10b981" : "#e0e0e0"}`, borderRadius: 8, fontSize: 13, outline: "none", boxSizing: "border-box" }} />
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={confirmarReset} disabled={digitado !== SENHA || loading} style={{ flex: 2, background: digitado === SENHA ? "#ef4444" : "#ccc", color: "#fff", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: digitado === SENHA ? "pointer" : "not-allowed" }}>
              {loading ? "Removendo..." : "🗑️ Confirmar limpeza"}
            </button>
            <button onClick={() => { setEtapa(0); setDigitado(""); }} style={{ flex: 1, background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── ABA CONFIGURAÇÕES ─────────────────────────────────────────
function Configuracoes({ config, onSave, statusLoja, garcons, onReloadGarcons }) {
  const [cfg, setCfg] = useState(config);
  const [subAba, setSubAba] = useState("horario");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // Marca que o usuario mexeu em algo. Enquanto true, o polling (que reescreve
  // `config` a cada 8s com um objeto novo) NAO pode sobrescrever o formulario.
  const editandoRef = useRef(false);
  const marcarEditado = () => { editandoRef.current = true; };
  useEffect(() => {
    if (editandoRef.current) return; // usuario esta digitando: nao resetar
    setCfg(config);
  }, [config]);
  async function salvar() {
    setSaving(true);
    const ok = await onSave(cfg);
    setSaving(false);
    if (ok === false) { alert("Nao foi possivel salvar. Verifique a conexao e tente de novo."); return; }
    editandoRef.current = false; // libera a ressincronizacao com o servidor
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  }
  function setHorario(dia, campo, v) { marcarEditado(); setCfg(p => ({ ...p, horarioFuncionamento: { ...p.horarioFuncionamento, [dia]: { ...p.horarioFuncionamento[dia], [campo]: v } } })); }
  function setMensagem(campo, v) { marcarEditado(); setCfg(p => ({ ...p, mensagensAutomaticas: { ...p.mensagensAutomaticas, [campo]: v } })); }
  function setFidelidade(campo, v) { marcarEditado(); setCfg(p => ({ ...p, fidelidade: { ...p.fidelidade, [campo]: v } })); }
  function setAvaliacao(campo, v) { marcarEditado(); setCfg(p => ({ ...p, avaliacao: { ...p.avaliacao, [campo]: v } })); }
  const inputStyle = { width: "100%", padding: "8px 10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 13, color: "#333", outline: "none", boxSizing: "border-box" };

  return (
    <div style={{ padding: "16px 14px", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ background: statusLoja?.aberto ? "#d1fae5" : "#fee2e2", borderRadius: 14, padding: "14px 16px", display: "flex", alignItems: "center", gap: 12, border: "1.5px solid " + (statusLoja?.aberto ? "#10b981" : "#ef4444") }}>
        <div style={{ fontSize: 28 }}>{statusLoja?.aberto ? "✅" : "🔴"}</div>
        <div>
          <div style={{ fontWeight: 800, fontSize: 15, color: statusLoja?.aberto ? "#065f46" : "#991b1b" }}>Loja {statusLoja?.aberto ? "ABERTA" : "FECHADA"} agora</div>
          {!statusLoja?.aberto && <div style={{ fontSize: 12, color: "#b91c1c", marginTop: 2 }}>Próxima abertura: {statusLoja?.proximaAbertura || "—"}</div>}
        </div>
      </div>
      <div style={{ display: "flex", background: "#f0f0f0", borderRadius: 10, padding: 3, gap: 1, flexWrap: "wrap" }}>
        {[["horario","🕐"],["notif","🔔"],["impressora","🖨️"],["fiscal","🧾"],["mensagens","💬"],["fidelidade","🏆"],["avaliacao","⭐"],["garcons","🧑‍🍳"],["pins","🔑"],["geral","⚙️"]].map(([k, l]) => (
          <button key={k} onClick={() => setSubAba(k)} style={{ flexShrink: 0, padding: "7px 10px", borderRadius: 8, border: "none", background: subAba === k ? "#fff" : "transparent", color: subAba === k ? "#7b1a0a" : "#888", fontWeight: subAba === k ? 700 : 500, fontSize: 13, cursor: "pointer", boxShadow: subAba === k ? "0 1px 4px rgba(0,0,0,0.1)" : "none" }}>{l}</button>
        ))}
      </div>

      {subAba === "horario" && (
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 14 }}>📅 Horário de funcionamento</div>
          {Object.entries(cfg.horarioFuncionamento).map(([dia, h]) => (
            <div key={dia} style={{ borderBottom: "1px solid #f5f5f5", paddingBottom: 10, marginBottom: 10 }}>
              <Toggle value={h.aberto} onChange={v => setHorario(dia, "aberto", v)} label={DIAS_SEMANA[dia]} />
              {h.aberto && (
                <div style={{ display: "flex", gap: 10, marginTop: 4, paddingLeft: 4 }}>
                  {[["abertura","Abertura"],["fechamento","Fechamento"]].map(([campo, lbl]) => (
                    <div key={campo} style={{ flex: 1 }}>
                      <div style={{ fontSize: 11, color: "#aaa", marginBottom: 3 }}>{lbl}</div>
                      <input type="time" value={h[campo]} onChange={e => setHorario(dia, campo, e.target.value)} style={inputStyle} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {subAba === "mensagens" && (
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>💬 Mensagens automáticas</div>
          <Toggle value={cfg.mensagensAutomaticas.ativo} onChange={v => setMensagem("ativo", v)} label="Ativar mensagens automáticas" sub="Envia WhatsApp ao mudar status" />
          <div style={{ opacity: cfg.mensagensAutomaticas.ativo ? 1 : 0.4, pointerEvents: cfg.mensagensAutomaticas.ativo ? "auto" : "none", display: "flex", flexDirection: "column", gap: 12 }}>
            {[["preparando","🔥 Ao preparar"],["entrega","🛵 Ao sair"],["entregue","✅ Ao entregar"],["cancelado","❌ Ao cancelar"]].map(([k, l]) => (
              <div key={k}>
                <div style={{ fontSize: 12, fontWeight: 600, color: "#666", marginBottom: 5 }}>{l}</div>
                <textarea value={cfg.mensagensAutomaticas[k]} onChange={e => setMensagem(k, e.target.value)} rows={2} style={{ ...inputStyle, resize: "vertical", fontFamily: "inherit" }} />
              </div>
            ))}
          </div>
        </div>
      )}

      {subAba === "fidelidade" && (
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🏆 Programa de fidelidade</div>
          <Toggle value={cfg.fidelidade.ativo} onChange={v => setFidelidade("ativo", v)} label="Ativar programa de fidelidade" sub="O bot avisa o cliente quando ganhar brinde. Ligado, a tela Fidelid. aparece no menu" />
          <div style={{ display: "flex", gap: 8 }}>
            <div style={{ flex: 1 }}><div style={{ fontSize: 12, fontWeight: 600, color: "#666", marginBottom: 5 }}>Pedidos para ganhar</div><input type="number" value={cfg.fidelidade.pedidosParaGanhar} onChange={e => setFidelidade("pedidosParaGanhar", parseInt(e.target.value))} style={inputStyle} /></div>
            <div style={{ flex: 2 }}><div style={{ fontSize: 12, fontWeight: 600, color: "#666", marginBottom: 5 }}>Brinde</div><input value={cfg.fidelidade.brinde} onChange={e => setFidelidade("brinde", e.target.value)} placeholder="Ex: 1 espetinho grátis" style={inputStyle} /></div>
          </div>
          <div><div style={{ fontSize: 12, fontWeight: 600, color: "#666", marginBottom: 5 }}>Mensagem ao ganhar</div><textarea value={cfg.fidelidade.mensagemGanhou} onChange={e => setFidelidade("mensagemGanhou", e.target.value)} rows={2} style={{ ...inputStyle, resize: "vertical", fontFamily: "inherit" }} /><div style={{ fontSize: 10, color: "#bbb", marginTop: 2 }}>Use {"{cliente}"}, {"{brinde}"}, {"{total}"} (total de pedidos)</div></div>
        </div>
      )}

      {subAba === "avaliacao" && (
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>⭐ Avaliação pós-entrega</div>
          <Toggle value={cfg.avaliacao.ativo} onChange={v => setAvaliacao("ativo", v)} label="Ativar avaliação automática" sub="Envia mensagem pedindo nota após entrega. Ligada, a tela Aval. aparece no menu" />
          <div><div style={{ fontSize: 12, fontWeight: 600, color: "#666", marginBottom: 5 }}>Enviar após (minutos)</div><input type="number" value={cfg.avaliacao.delayMinutos} onChange={e => setAvaliacao("delayMinutos", parseInt(e.target.value))} style={inputStyle} /></div>
          <div><div style={{ fontSize: 12, fontWeight: 600, color: "#666", marginBottom: 5 }}>Mensagem de avaliação</div><textarea value={cfg.avaliacao.mensagem} onChange={e => setAvaliacao("mensagem", e.target.value)} rows={3} style={{ ...inputStyle, resize: "vertical", fontFamily: "inherit" }} /></div>
          <div><div style={{ fontSize: 12, fontWeight: 600, color: "#666", marginBottom: 5 }}>Mensagem de agradecimento</div><textarea value={cfg.avaliacao.mensagemObrigado} onChange={e => setAvaliacao("mensagemObrigado", e.target.value)} rows={2} style={{ ...inputStyle, resize: "vertical", fontFamily: "inherit" }} /></div>
        </div>
      )}

      {subAba === "notif" && (
        <NotificacoesConfig />
      )}

      {subAba === "impressora" && (
        <ImpressoraConfig />
      )}

      {subAba === "fiscal" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <CertificadoConfig />
          <SugestoesFiscais />
          <FiscalConfig />
          <ResumoFiscal />
        </div>
      )}

      {subAba === "garcons" && (
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🧑‍🍳 Gerenciar Garçons</div>
          <GarcomManager garcons={garcons} onReload={onReloadGarcons} />
        </div>
      )}

      {subAba === "pins" && (
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🔑 PINs de acesso</div>
          <div style={{ background: "#fef3c7", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#92400e" }}>
            ⚠️ Altere os PINs com cuidado. Informe os novos PINs aos funcionários antes de salvar.
          </div>
          <PinManager />
        </div>
      )}

      {subAba === "geral" && (
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>⚙️ Geral</div>
          {[["nomeEstabelecimento","Nome do estabelecimento"],["nomeAgente","Nome do agente IA"]].map(([campo, lbl]) => (
            <div key={campo}><div style={{ fontSize: 12, fontWeight: 600, color: "#666", marginBottom: 5 }}>{lbl}</div><input value={cfg[campo]} onChange={e => { marcarEditado(); setCfg(p => ({ ...p, [campo]: e.target.value })); }} style={inputStyle} /></div>
          ))}
          <div style={{ display: "flex", gap: 8 }}>
            {[["taxaEntrega","Taxa (R$)","number",0.5],["tempoEntregaMin","Mín. (min)","number",1],["tempoEntregaMax","Máx. (min)","number",1]].map(([campo, lbl, type, step]) => (
              <div key={campo} style={{ flex: 1 }}><div style={{ fontSize: 12, fontWeight: 600, color: "#666", marginBottom: 5 }}>{lbl}</div><input type={type} step={step} value={cfg[campo]} onChange={e => { marcarEditado(); const v = e.target.value; setCfg(p => ({ ...p, [campo]: v === "" ? "" : (parseFloat(v) ?? "") })); }} style={inputStyle} /></div>
            ))}
          </div>
        </div>
      )}

      {/* RESET DE DADOS */}
      {subAba === "geral" && <ResetDados backendUrl={BACKEND_URL} />}

      <button onClick={salvar} disabled={saving} style={{ background: saved ? "#10b981" : saving ? "#aaa" : "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 12, padding: "13px 0", fontWeight: 800, fontSize: 15, cursor: saving ? "not-allowed" : "pointer", transition: "all 0.2s" }}>
        {saved ? "✅ Salvo!" : saving ? "Salvando..." : "💾 Salvar configurações"}
      </button>
    </div>
  );
}

// ── FECHAMENTO DO DIA ─────────────────────────────────────────
// ── CAIXA: ABRIR, SAÍDAS, REFORÇO E CONFERÊNCIA DA GAVETA ─────
// A dona abre o caixa com o fundo de troco; ao fechar, o sistema diz quanto
// deveria ter na gaveta e ela confere com o que contou. Saída com motivo de
// pagamento (motoboy, compra) vira gasto do mês também, para não lançar duas vezes.
const MOTIVOS_SAIDA = [
  { k: "motoboy", rotulo: "Pagar motoboy / entregador", gasto: "Entregador / motoboy" },
  { k: "compra",  rotulo: "Pagar compra ou conta (vira gasto)", gasto: "escolher" },
  { k: "banco",   rotulo: "Levar ao banco / guardar", gasto: null },
  { k: "outro",   rotulo: "Outro motivo (só retirada)", gasto: null },
];
const horaCurta = (d) => new Date(d).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });

function CaixaGaveta({ backendUrl, conf, recarregar }) {
  const [modo, setModo] = useState(null);          // abrir | saida | reforco
  const [valor, setValor] = useState("");
  const [motivo, setMotivo] = useState("motoboy");
  const [tipoGasto, setTipoGasto] = useState("Mercadoria / carnes");
  const [texto, setTexto] = useState("");
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState("");
  const campo = useRef(null);

  function abrirModo(m) { setModo(m); setValor(m === "abrir" && conf?.abertura != null ? moedaDeNumero(conf.abertura) : ""); setTexto(""); setErro(""); setTimeout(() => campo.current?.focus(), 50); }
  function fechar() { setModo(null); setErro(""); }

  async function confirmar() {
    const v = valor.trim() === "" ? NaN : parseMoedaGlobal(valor);
    if (!Number.isFinite(v) || v < 0 || (modo !== "abrir" && v <= 0)) return setErro("Informe o valor (ex.: 150,00).");
    setSalvando(true); setErro("");
    try {
      let r;
      if (modo === "abrir") {
        r = await authFetch(backendUrl + "/caixa/abrir", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ valor: v }) });
      } else if (modo === "reforco") {
        r = await authFetch(backendUrl + "/caixa/movimento", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tipo: "reforco", valor: v, motivo: texto.trim() || "Reforço de troco" }) });
      } else {
        const m = MOTIVOS_SAIDA.find(x => x.k === motivo) || MOTIVOS_SAIDA[0];
        const gasto = m.gasto ? { tipo: m.gasto === "escolher" ? tipoGasto : m.gasto } : undefined;
        const motivoTexto = texto.trim() || (m.k === "motoboy" ? "Pagamento do motoboy" : m.k === "banco" ? "Levado ao banco" : m.rotulo);
        r = await authFetch(backendUrl + "/caixa/movimento", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tipo: "retirada", valor: v, motivo: motivoTexto, gasto }) });
      }
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setErro(d.erro || "Não foi possível salvar."); setSalvando(false); return; }
      setModo(null); setValor(""); setTexto("");
      recarregar();
    } catch { setErro("Sem conexão. Tente de novo."); }
    setSalvando(false);
  }
  async function excluir(m) {
    const rotulo = m.tipo === "gasto" ? "gasto" : m.tipo === "reforco" ? "reforço" : "saída";
    if (!window.confirm(`Excluir ${rotulo} de ${fmtBR(m.valor)}${m.motivo ? ` (${m.motivo})` : ""}?`)) return;
    try {
      const r = await authFetch(backendUrl + (m.tipo === "gasto" ? "/despesas/" : "/caixa/movimento/") + m.id, { method: "DELETE" });
      if (!r.ok) { const e = await r.json().catch(() => ({})); setErro(e.erro || "Não foi possível excluir."); return; }
      recarregar();
    } catch { setErro("Sem conexão. Tente de novo."); }
  }

  const inp = { width: "100%", padding: "11px 12px", border: "1.5px solid #e0e0e0", borderRadius: 10, fontSize: 15, color: "#333", outline: "none", boxSizing: "border-box", background: "#fff" };
  const lbl = { fontSize: 11, color: "#888", marginBottom: 4, fontWeight: 600 };
  const btn = (bg, cor, borda) => ({ flex: "1 1 140px", background: bg, color: cor, border: borda ? `1.5px solid ${borda}` : "none", borderRadius: 10, padding: "11px 8px", fontWeight: 700, fontSize: 13, cursor: "pointer" });
  const aberto = conf?.abertura != null;
  const motivoSel = MOTIVOS_SAIDA.find(x => x.k === motivo) || MOTIVOS_SAIDA[0];
  const icone = { retirada: "➖", reforco: "➕", gasto: "💸", equipe: "👥", devolvido: "💵" };

  return (
    <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", border: aberto ? "1.5px solid transparent" : "1.5px solid #f59e0b" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>💵 Gaveta do caixa</div>
          <div style={{ fontSize: 12, color: aberto ? "#065f46" : "#b45309", marginTop: 2 }}>
            {!conf ? "Carregando..." : aberto
              ? <>Caixa aberto às <strong>{horaCurta(conf.aberturaEm)}</strong> com <strong>{fmtBR(conf.abertura)}</strong> de troco</>
              : "Caixa ainda não foi aberto: informe quanto tem na gaveta."}
          </div>
        </div>
        {conf && (
          <div style={{ textAlign: "right" }}>
            <div style={{ fontSize: 10, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Deveria ter agora</div>
            <div style={{ fontWeight: 800, fontSize: 18, color: "#7b1a0a" }}>{fmtBR(conf.esperadoComDelivery)}</div>
          </div>
        )}
      </div>

      {!modo && (
        <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          <button onClick={() => abrirModo("abrir")} style={btn(aberto ? "#fff" : "linear-gradient(135deg,#7b1a0a,#c0392b)", aberto ? "#7b1a0a" : "#fff", aberto ? "#7b1a0a" : null)}>{aberto ? "✏️ Corrigir abertura" : "🔓 Abrir caixa"}</button>
          <button onClick={() => abrirModo("saida")} style={btn("#fff", "#b91c1c", "#fca5a5")}>➖ Saída de dinheiro</button>
          <button onClick={() => abrirModo("reforco")} style={btn("#fff", "#065f46", "#a7f3d0")}>➕ Reforço de troco</button>
        </div>
      )}

      {modo && (
        <div style={{ marginTop: 12, background: "#faf9f8", borderRadius: 12, padding: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 8 }}>
            {modo === "abrir" ? "🔓 Quanto tem na gaveta agora?" : modo === "saida" ? "➖ Saída de dinheiro da gaveta" : "➕ Reforço de troco"}
          </div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <div style={{ flex: "1 1 130px" }}>
              <div style={lbl}>Valor (R$)</div>
              <InputDinheiro inputRef={campo} value={valor} onChange={setValor} style={{ ...inp, fontWeight: 700, fontSize: 18 }} onKeyDown={e => { if (e.key === "Enter") confirmar(); }} />
            </div>
            {modo === "saida" && (
              <div style={{ flex: "2 1 200px" }}>
                <div style={lbl}>Motivo</div>
                <select value={motivo} onChange={e => setMotivo(e.target.value)} style={inp}>
                  {MOTIVOS_SAIDA.map(m => <option key={m.k} value={m.k}>{m.rotulo}</option>)}
                </select>
              </div>
            )}
            {modo === "saida" && motivoSel.gasto === "escolher" && (
              <div style={{ flex: "2 1 200px" }}>
                <div style={lbl}>Tipo do gasto</div>
                <select value={tipoGasto} onChange={e => setTipoGasto(e.target.value)} style={inp}>
                  {TIPOS_GASTO.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
            )}
          </div>
          {modo !== "abrir" && (
            <div style={{ marginTop: 8 }}>
              <div style={lbl}>Descrição (opcional)</div>
              <input value={texto} onChange={e => setTexto(e.target.value)} placeholder={modo === "saida" ? "ex.: 3 entregas do João" : "ex.: moedas do banco"} maxLength={120} style={inp} onKeyDown={e => { if (e.key === "Enter") confirmar(); }} />
            </div>
          )}
          {modo === "saida" && motivoSel.gasto && <div style={{ fontSize: 11, color: "#1d4ed8", marginTop: 6 }}>Vai aparecer também em Relatórios → Gastos, como pago com dinheiro da gaveta.</div>}
          {erro && <div style={{ marginTop: 8, color: "#b91c1c", fontSize: 12, fontWeight: 600 }}>{erro}</div>}
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <button onClick={confirmar} disabled={salvando} style={{ flex: 2, background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "12px 0", fontWeight: 800, fontSize: 14, cursor: "pointer", opacity: salvando ? 0.6 : 1 }}>{salvando ? "Salvando..." : "Confirmar"}</button>
            <button onClick={fechar} style={{ flex: 1, background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "12px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
          </div>
        </div>
      )}

      {conf && (conf.movimentos?.length > 0 || conf.dinheiroSalao > 0 || conf.dinheiroDelivery > 0) && (
        <div style={{ marginTop: 12, fontSize: 12.5 }}>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0", color: "#555" }}><span>Fundo de abertura</span><span>{aberto ? fmtBR(conf.abertura) : "—"}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0", color: "#555" }}><span>+ Vendas do salão em dinheiro</span><span>{fmtBR(conf.dinheiroSalao)}</span></div>
          {conf.dinheiroDelivery > 0 && <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0", color: "#555" }}><span>+ Delivery em dinheiro</span><span>{fmtBR(conf.dinheiroDelivery)}</span></div>}
          {conf.movimentos.map(m => (
            <div key={m.id} style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 0", borderTop: "1px solid #f5f5f5" }}>
              <span style={{ flex: 1, color: "#555", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{icone[m.tipo]} {m.motivo || (m.tipo === "reforco" ? "Reforço" : "Saída")} <span style={{ color: "#aaa" }}>· {horaCurta(m.data)}</span></span>
              <span style={{ fontWeight: 700, color: m.tipo === "reforco" || m.tipo === "equipe" ? "#065f46" : "#b91c1c" }}>{m.tipo === "reforco" || m.tipo === "equipe" ? "+" : "−"} {fmtBR(m.valor)}</span>
              {/* Consumo da equipe pago: desfaz a baixa em Relatórios → Equipe */}
              {m.tipo === "equipe" || m.tipo === "devolvido"
                ? <span title={m.tipo === "equipe" ? "Para tirar, desfaça a baixa em Relatórios → Equipe" : "Troco em dinheiro de uma venda: para mudar, corrija a venda em Relatórios → Vendas"} style={{ fontSize: 13, padding: "0 2px", opacity: 0.35 }}>🔒</span>
                : <button onClick={() => excluir(m)} title="Excluir" style={{ background: "none", border: "none", cursor: "pointer", fontSize: 13, padding: "0 2px" }}>🗑️</button>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function FechamentoDia({ backendUrl, pedidos, historicoSalao, faturadoSalao, mesasSalao, onFechou, periodo }) {
  const [historico, setHistorico] = useState([]);
  const [loading, setLoading] = useState(false);
  const [confirmando, setConfirmando] = useState(false);
  const [obs, setObs] = useState("");
  const [msg, setMsg] = useState(null);
  const [aberto, setAberto] = useState(null); // _id do fechamento expandido
  // Conferência da gaveta (abertura, saídas, reforços, esperado)
  const [conf, setConf] = useState(null);
  const [contado, setContado] = useState("");
  const [deliveryNaGaveta, setDeliveryNaGaveta] = useState(true);

  function showMsg(texto, tipo="ok") { setMsg({texto,tipo}); setTimeout(()=>setMsg(null),4000); }

  async function carregar() {
    try {
      const r = await authFetch(backendUrl+"/fechamento-dia");
      if(r.ok) setHistorico(await r.json());
    } catch {}
  }
  async function carregarConf() {
    try {
      const r = await authFetch(backendUrl + "/caixa/conferencia");
      if (r.ok) setConf(await r.json());
    } catch {}
  }

  // Desde quando o caixa esta aberto. Sem isso a dona olha os numeros da tela
  // sem saber que pedaco do movimento eles cobrem.
  // (o periodo vem do painel principal, que tambem usa ele na aba Pedidos)

  useEffect(()=>{ carregar(); carregarConf(); },[]);
  // A gaveta muda a cada venda em dinheiro: atualiza quando o movimento muda
  useEffect(()=>{ carregarConf(); },[historicoSalao.length, pedidos.length, periodo?.inicio]);

  // Resumo do expediente atual (antes de fechar). Vai das 06:00 as 06:00,
  // igual ao servidor: o periodo vai do ultimo fechamento ate agora, e so
  // muda quando alguem aperta o botao — nunca sozinho no relogio.
  const hoje = periodo?.inicio ? new Date(periodo.inicio) : inicioDoExpediente();
  const pedidosHoje = pedidos.filter(p=>p.status==="entregue"&&momentoEntrega(p)>=hoje);
  const totalDelivery = pedidosHoje.reduce((s,p)=>s+(p.total||0),0);
  const totalSalaoHoje = faturadoSalao + mesasSalao.reduce((s,m)=>s+totMesaVenda(m),0);
  const totalGeral = totalDelivery + totalSalaoHoje;

  // Por garçom do dia
  const gMap = {};
  historicoSalao.forEach(v=>{
    const g = v.garcom&&v.garcom!=="—"?v.garcom:"Sem garçom";
    if(!gMap[g]) gMap[g]={nome:g,vendas:0,total:0};
    gMap[g].vendas+=1; gMap[g].total+=(v.total||0);
  });
  const porGarcom = Object.values(gMap).sort((a,b)=>b.total-a.total);

  // Gorjeta nao e faturamento, mas esta dentro do que entrou em cada forma de
  // pagamento. Sem mostrar separado, o dono ve "Pagamentos" maior que o
  // faturamento e acha que tem erro.
  const gorjetasSalao = historicoSalao.reduce((soma,v)=>soma+(Number(v.gorjeta)||0),0);
  // Cortesia: não entrou no caixa nem é faturamento; só mostra quanto a casa deu
  const cortesiasSalao = historicoSalao.reduce((soma,v)=>soma+(Number(v.cortesia)||0),0);
  // Troco em dinheiro de quem passou a mais no cartão/Pix: está dentro do
  // cartão/Pix acima (bate com a maquininha), mas saiu da gaveta e não é venda
  const devolvidoSalao = historicoSalao.reduce((soma,v)=>soma+(Number(v.dinheiroDevolvido)||0),0);

  // Por forma de pagamento
  const porPag = {pix:0,cartao:0,dinheiro:0};
  historicoSalao.forEach(v=>{
    // Comanda dividida soma em cada forma o valor que coube a ela; sem isso o
    // "misto" viraria uma coluna fantasma e o dinheiro sumia do fechamento.
    const partes = Array.isArray(v.pagamentos) && v.pagamentos.length
      ? v.pagamentos
      : [{ tipo: v.pagamento || "dinheiro", valor: v.total || 0 }];
    partes.forEach(pt => {
      if (porPag[pt.tipo] === undefined) return;
      porPag[pt.tipo] += Number(pt.valor) || 0;
    });
  });
  // Delivery entra pela forma marcada no cartao do pedido. Sem marcacao vai
  // para "sem forma informada": a soma continua batendo com o total e a dona
  // ve o que falta marcar. (O Pix de R$ 42 do delivery ficava fora daqui.)
  let deliverySemForma = 0;
  pedidosHoje.forEach(p=>{
    if (porPag[p.pagamento] !== undefined) porPag[p.pagamento] += p.total||0;
    else deliverySemForma += p.total||0;
  });

  async function abrirConfirmacao() {
    await carregarConf();          // números frescos na hora de conferir
    setContado(""); setDeliveryNaGaveta(true);
    setConfirmando(true);
  }

  async function fecharDia() {
    setLoading(true);
    try {
      const contadoN = contado.trim() === "" ? null : parseMoedaGlobal(contado);
      const r = await authFetch(backendUrl+"/fechamento-dia",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({obs, contado: contadoN, deliveryNaGaveta})});
      const data = await r.json();
      if(!r.ok) { setLoading(false); return showMsg(data.erro||"Erro ao fechar o dia.","erro"); }
      const dif = data.caixa?.diferenca;
      showMsg(dif == null ? "✅ Caixa fechado. Os numeros da tela recomecam do zero."
        : Math.abs(dif) < 0.005 ? "✅ Caixa fechado e a gaveta bateu certinho."
        : `✅ Caixa fechado. Gaveta ${dif > 0 ? "sobrou" : "faltou"} ${fmtBR(Math.abs(dif))}.`);
      setConfirmando(false); setObs(""); setContado("");
      carregar(); carregarConf();
      // Puxa o periodo novo na hora: sem isso a tela ficava com os numeros
      // velhos ate a proxima sincronizacao, e parecia que nao tinha fechado.
      if (onFechou) onFechou();
    } catch { showMsg("Erro de conexão.","erro"); }
    setLoading(false);
  }

  function imprimirFechamento(f) {
    const win = abrirJanelaImpressao("width=480,height=700");
    if (!win) return;
    const dataFmt = new Date(f.data).toLocaleDateString("pt-BR",{day:"2-digit",month:"2-digit",year:"numeric"});
    const horaFmt = new Date(f.data).toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"});
    win.document.write(`<!DOCTYPE html><html>
<head><title>Fechamento ${f.dataStr}</title>
<style>
  body{font-family:'Courier New',monospace;padding:20px;max-width:340px;margin:0 auto}
  h2{text-align:center;font-size:16px;margin:0 0 2px}
  .sub{text-align:center;font-size:12px;color:#555;margin-bottom:14px}
  hr{border:none;border-top:2px dashed #000;margin:10px 0}
  .linha{display:flex;justify-content:space-between;font-size:13px;padding:4px 0}
  .total{display:flex;justify-content:space-between;font-size:16px;font-weight:bold;padding:8px 0;border-top:2px solid #000;margin-top:4px}
  .sec{font-size:11px;font-weight:bold;text-transform:uppercase;letter-spacing:1px;color:#888;margin:10px 0 4px}
  .rodape{text-align:center;font-size:11px;color:#999;margin-top:14px}
  @media print{button{display:none}}
</style></head><body>
  <h2>👑 Império dos Espetos</h2>
  <div class="sub">Fechamento do Dia — ${dataFmt}</div>
  <div style="text-align:center;font-size:11px;color:#888">Emitido às ${horaFmt}</div>
  <hr>
  <div class="sec">Resumo geral</div>
  <div class="linha"><span>🛵 Delivery (${f.pedidosDelivery} pedidos)</span><span>${fmtBR(f.totalDelivery)}</span></div>
  <div class="linha"><span>🍽️ Salão (${f.vendasSalao} vendas)</span><span>${fmtBR(f.totalSalao)}</span></div>
  <div class="total"><span>TOTAL DO DIA</span><span>${fmtBR(f.totalGeral)}</span></div>
  <hr>
  <div class="sec">Formas de pagamento (salão)</div>
  ${f.porPagamento?.pix>0?`<div class="linha"><span>🟢 Pix</span><span>${fmtBR(f.porPagamento.pix)}</span></div>`:""}
  ${f.porPagamento?.cartao>0?`<div class="linha"><span>💳 Cartão</span><span>${fmtBR(f.porPagamento.cartao)}</span></div>`:""}
  ${f.porPagamento?.dinheiro>0?`<div class="linha"><span>💵 Dinheiro</span><span>${fmtBR(f.porPagamento.dinheiro)}</span></div>`:""}
  ${f.deliverySemForma>0?`<div class="linha"><span>🛵 Delivery sem forma informada</span><span>${fmtBR(f.deliverySemForma)}</span></div>`:""}
  ${f.caixa?.dinheiroDevolvido>0?`<div class="linha"><span>💵 Troco em dinheiro (incluso no cartão/Pix)</span><span>${fmtBR(f.caixa.dinheiroDevolvido)}</span></div>`:""}
  ${f.totalCortesias>0?`<div class="linha"><span>🎁 Cortesias (não cobradas)</span><span>${fmtBR(f.totalCortesias)}</span></div>`:""}
  ${f.totalGorjetas>0?`<div class="linha"><span>🙏 Gorjetas (inclusas acima)</span><span>${fmtBR(f.totalGorjetas)}</span></div>
  <div style="font-size:10px;color:#888;margin-top:2px">Gorjeta nao e faturamento — entrou no caixa, mas nao foi venda.</div>`:""}
  ${f.porGarcom?.length>0?`
  <hr>
  <div class="sec">Por garçom</div>
  ${f.porGarcom.map(g=>`<div class="linha"><span>🧑‍🍳 ${g.nome} (${g.vendas}x)${g.gorjeta>0?` <small style="color:#065f46">+ ${fmtBR(g.gorjeta)} gorjeta</small>`:""}</span><span>${fmtBR(g.total)}</span></div>`).join("")}
  `:""}
  ${f.caixa?.esperado!=null?`
  <hr>
  <div class="sec">Conferência da gaveta</div>
  <div class="linha"><span>Fundo de abertura</span><span>${fmtBR((f.caixa.abertura||0))}</span></div>
  <div class="linha"><span>+ Salão em dinheiro</span><span>${fmtBR((f.caixa.dinheiroSalao||0))}</span></div>
  ${f.caixa.dinheiroDelivery>0?`<div class="linha"><span>${f.caixa.deliveryNaGaveta?"+ Delivery em dinheiro":"Delivery em dinheiro (fora da gaveta)"}</span><span>${fmtBR(f.caixa.dinheiroDelivery)}</span></div>`:""}
  ${f.caixa.reforcos>0?`<div class="linha"><span>+ Reforços</span><span>${fmtBR(f.caixa.reforcos)}</span></div>`:""}
  ${f.caixa.equipeDinheiro>0?`<div class="linha"><span>+ Consumo da equipe (dinheiro)</span><span>${fmtBR(f.caixa.equipeDinheiro)}</span></div>`:""}
  ${f.caixa.dinheiroDevolvido>0?`<div class="linha"><span>- Troco em dinheiro (cartão/Pix)</span><span>${fmtBR(f.caixa.dinheiroDevolvido)}</span></div>`:""}
  ${f.caixa.retiradas>0?`<div class="linha"><span>- Saídas</span><span>${fmtBR(f.caixa.retiradas)}</span></div>`:""}
  ${f.caixa.gastosDoCaixa>0?`<div class="linha"><span>- Gastos pagos da gaveta</span><span>${fmtBR(f.caixa.gastosDoCaixa)}</span></div>`:""}
  <div class="total"><span>ESPERADO</span><span>${fmtBR(f.caixa.esperado)}</span></div>
  ${f.caixa.contado!=null?`<div class="linha"><span>Contado na gaveta</span><span>${fmtBR(f.caixa.contado)}</span></div>
  <div class="linha" style="font-weight:bold"><span>${f.caixa.diferenca>=0?"Sobrou":"Faltou"}</span><span>${fmtBR(Math.abs(f.caixa.diferenca))}</span></div>`:`<div class="linha"><span>Gaveta não foi contada</span><span></span></div>`}
  `:""}
  ${f.obs?`<hr><div style="font-size:12px;color:#555">📝 ${f.obs}</div>`:""}
  <div class="rodape">— Fim do relatório —</div>
  <br><button onclick="window.print()" style="width:100%;padding:10px;font-size:14px;cursor:pointer">🖨️ Imprimir</button>
</body></html>`);
    win.document.close();
    setTimeout(()=>win.print(),400);
  }

  const inp = {width:"100%",padding:"8px 10px",border:"1.5px solid #e0e0e0",borderRadius:8,fontSize:13,color:"#333",outline:"none",boxSizing:"border-box"};

  return (
    <div style={{padding:"16px 14px",display:"flex",flexDirection:"column",gap:14}}>

      {/* Resumo do periodo aberto */}
      <div style={{background:"linear-gradient(135deg,#7b1a0a,#c0392b)",borderRadius:16,padding:16,color:"#fff"}}>
        <div style={{fontSize:11,opacity:0.8,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>
          {new Date().toLocaleDateString("pt-BR",{weekday:"long",day:"2-digit",month:"long"})}
        </div>
        <div style={{fontWeight:800,fontSize:22,marginBottom:4}}>Caixa aberto</div>
        {/* Sem isto, a dona olha os numeros sem saber que pedaco do movimento
            eles cobrem — e era justamente essa a duvida dela. */}
        <div style={{fontSize:12,opacity:0.85,marginBottom:12,lineHeight:1.5}}>
          {periodo?.nuncaFechou
            ? "Desde o começo — nenhum fechamento registrado ainda."
            : periodo?.inicio
              ? <>Desde <strong>{new Date(periodo.inicio).toLocaleString("pt-BR",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"})}</strong>, quando o caixa foi fechado.</>
              : "Carregando período..."}
        </div>
        <div style={{display:"flex",gap:10,marginBottom:12}}>
          <div style={{flex:1,background:"rgba(255,255,255,0.15)",borderRadius:12,padding:"10px 12px"}}>
            <div style={{fontSize:11,opacity:0.8}}>🛵 Delivery</div>
            <div style={{fontWeight:800,fontSize:16,marginTop:2}}>{fmtBR(totalDelivery)}</div>
            <div style={{fontSize:10,opacity:0.7}}>{pedidosHoje.length} pedidos</div>
          </div>
          <div style={{flex:1,background:"rgba(255,255,255,0.15)",borderRadius:12,padding:"10px 12px"}}>
            <div style={{fontSize:11,opacity:0.8}}>🍽️ Salão</div>
            <div style={{fontWeight:800,fontSize:16,marginTop:2}}>{fmtBR(totalSalaoHoje)}</div>
            <div style={{fontSize:10,opacity:0.7}}>{historicoSalao.length} vendas</div>
          </div>
        </div>
        <div style={{background:"rgba(255,255,255,0.2)",borderRadius:12,padding:"10px 14px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <span style={{fontWeight:700,fontSize:14}}>💰 Total geral</span>
          <span style={{fontWeight:900,fontSize:20}}>{fmtBR(totalGeral)}</span>
        </div>
      </div>

      {/* Gaveta: abrir caixa, saídas, reforço e quanto deveria ter */}
      <CaixaGaveta backendUrl={backendUrl} conf={conf} recarregar={carregarConf} />

      {/* Formas de pagamento e garçons do dia */}
      {(porGarcom.length>0||Object.values(porPag).some(v=>v>0)||deliverySemForma>0)&&(
        <div style={{display:"flex",gap:10}}>
          {(Object.values(porPag).some(v=>v>0)||deliverySemForma>0)&&(
            <div style={{flex:1,background:"#fff",borderRadius:14,padding:14,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
              <div style={{fontSize:11,fontWeight:700,color:"#888",marginBottom:8,textTransform:"uppercase"}}>Pagamentos</div>
              {porPag.pix>0&&<div style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"3px 0"}}><span>🟢 Pix</span><span style={{fontWeight:700}}>{fmtBR(porPag.pix)}</span></div>}
              {porPag.cartao>0&&<div style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"3px 0"}}><span>💳 Cartão</span><span style={{fontWeight:700}}>{fmtBR(porPag.cartao)}</span></div>}
              {porPag.dinheiro>0&&<div style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"3px 0"}}><span>💵 Dinheiro</span><span style={{fontWeight:700}}>{fmtBR(porPag.dinheiro)}</span></div>}
              {deliverySemForma>0&&<div style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"3px 0",color:"#b45309"}} title="Marque a forma de pagamento no cartão do pedido, na aba Pedidos"><span>🛵 Delivery sem forma informada</span><span style={{fontWeight:700}}>{fmtBR(deliverySemForma)}</span></div>}
              {devolvidoSalao>0&&(
                <div style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"3px 0",marginTop:6,color:"#1d4ed8"}} title="Cliente passou a mais no cartão/Pix e levou a diferença em dinheiro. Está dentro do cartão/Pix acima e já saiu da gaveta.">
                  <span>💵 Troco em dinheiro (incluso no cartão/Pix)</span><span style={{fontWeight:700}}>{fmtBR(devolvidoSalao)}</span>
                </div>
              )}
              {cortesiasSalao>0&&(
                <div style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"3px 0",marginTop:6,color:"#a21caf"}} title="Itens que a casa deu. Saíram do estoque, mas não foram cobrados nem entraram no caixa.">
                  <span>🎁 Cortesias (não cobradas)</span><span style={{fontWeight:700}}>{fmtBR(cortesiasSalao)}</span>
                </div>
              )}
              {gorjetasSalao>0&&(
                <div style={{marginTop:8,paddingTop:8,borderTop:"1px dashed #f0f0f0"}}>
                  <div style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"3px 0",color:"#065f46"}}>
                    <span>🙏 Gorjetas (inclusas acima)</span><span style={{fontWeight:700}}>{fmtBR(gorjetasSalao)}</span>
                  </div>
                  <div style={{fontSize:10,color:"#999",lineHeight:1.5,marginTop:3}}>
                    Não é faturamento. É a diferença entre o que entrou e o que foi vendido.
                  </div>
                </div>
              )}
            </div>
          )}
          {porGarcom.length>0&&(
            <div style={{flex:1,background:"#fff",borderRadius:14,padding:14,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
              <div style={{fontSize:11,fontWeight:700,color:"#888",marginBottom:8,textTransform:"uppercase"}}>Garçons</div>
              {porGarcom.map(g=>(
                <div key={g.nome} style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"3px 0"}}>
                  <span>🧑‍🍳 {g.nome}</span><span style={{fontWeight:700}}>{fmtBR(g.total)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Botão fechar o caixa */}
      {!confirmando ? (
          <button onClick={abrirConfirmacao} disabled={totalGeral<=0}
            style={{background:totalGeral>0?"linear-gradient(135deg,#065f46,#10b981)":"#ccc",color:"#fff",border:"none",borderRadius:14,padding:"14px 0",fontWeight:800,fontSize:15,cursor:totalGeral>0?"pointer":"not-allowed"}}>
            {totalGeral>0 ? "🔒 Fechar caixa" : "Nada para fechar ainda"}
          </button>
        ) : (
          <div style={{background:"#fff",borderRadius:14,padding:16,border:"1.5px solid #10b981",boxShadow:"0 2px 12px rgba(0,0,0,0.1)"}}>
            <div style={{fontWeight:700,fontSize:14,marginBottom:4}}>🔒 Confirmar fechamento do caixa?</div>
            <div style={{fontSize:12,color:"#888",marginBottom:12}}>
              Fecha o período aberto e começa um novo a partir de agora. O painel
              <strong> não zera sozinho</strong> — só neste botão.
            </div>

            {/* Conferência da gaveta: esperado x contado */}
            {conf && (() => {
              const esperado = deliveryNaGaveta ? conf.esperadoComDelivery : conf.esperadoSemDelivery;
              const c = contado.trim() === "" ? null : parseMoedaGlobal(contado);
              const dif = c === null ? null : Math.round((c - esperado) * 100) / 100;
              const li = (r, v, cor = "#555") => <div style={{display:"flex",justifyContent:"space-between",fontSize:12.5,padding:"3px 0",color:cor}}><span>{r}</span><span>{v}</span></div>;
              return (
                <div style={{background:"#faf9f8",borderRadius:12,padding:12,marginBottom:12}}>
                  <div style={{fontSize:12,fontWeight:700,color:"#333",marginBottom:6}}>💵 Conferência da gaveta</div>
                  {li("Fundo de abertura", conf.abertura != null ? fmtBR(conf.abertura) : "não informado", conf.abertura != null ? "#555" : "#b45309")}
                  {li("+ Salão em dinheiro", fmtBR(conf.dinheiroSalao))}
                  {conf.dinheiroDelivery > 0 && (
                    <label style={{display:"flex",justifyContent:"space-between",alignItems:"center",fontSize:12.5,padding:"3px 0",color:"#555",cursor:"pointer"}}>
                      <span><input type="checkbox" checked={deliveryNaGaveta} onChange={e=>setDeliveryNaGaveta(e.target.checked)} style={{marginRight:6}} />+ Delivery em dinheiro entrou na gaveta</span>
                      <span>{fmtBR(conf.dinheiroDelivery)}</span>
                    </label>
                  )}
                  {conf.reforcos > 0 && li("+ Reforços de troco", fmtBR(conf.reforcos), "#065f46")}
                  {conf.equipeDinheiro > 0 && li("+ Consumo da equipe pago em dinheiro", fmtBR(conf.equipeDinheiro), "#065f46")}
                  {conf.retiradas > 0 && li("− Saídas", fmtBR(conf.retiradas), "#b91c1c")}
                  {conf.dinheiroDevolvido > 0 && li("− Troco em dinheiro (passado no cartão/Pix)", fmtBR(conf.dinheiroDevolvido), "#b91c1c")}
                  {conf.gastosDoCaixa > 0 && li("− Gastos pagos da gaveta", fmtBR(conf.gastosDoCaixa), "#b91c1c")}
                  <div style={{display:"flex",justifyContent:"space-between",fontSize:14,fontWeight:800,padding:"6px 0",borderTop:"1px solid #e5e5e5",marginTop:4,color:"#333"}}><span>Deveria ter na gaveta</span><span>{fmtBR(esperado)}</span></div>
                  <div style={{marginTop:8}}>
                    <div style={{fontSize:11,color:"#888",marginBottom:3,fontWeight:600}}>Quanto você contou na gaveta? (opcional)</div>
                    <InputDinheiro value={contado} onChange={setContado} style={{...inp,fontSize:17,fontWeight:700,padding:"10px 12px"}} />
                  </div>
                  {dif !== null && (
                    <div style={{marginTop:8,padding:"8px 10px",borderRadius:9,fontWeight:800,fontSize:14,background:Math.abs(dif)<0.005?"#d1fae5":dif>0?"#fef3c7":"#fee2e2",color:Math.abs(dif)<0.005?"#065f46":dif>0?"#92400e":"#991b1b"}}>
                      {Math.abs(dif)<0.005 ? "✅ Bateu certinho" : dif>0 ? `Sobrou ${fmtBR(dif)}` : `Faltou ${fmtBR(-dif)}`}
                    </div>
                  )}
                </div>
              );
            })()}

            <div style={{marginBottom:10}}>
              <div style={{fontSize:11,color:"#888",marginBottom:3}}>Observação (opcional)</div>
              <input value={obs} onChange={e=>setObs(e.target.value)} placeholder="Ex: Movimento fraco, faltou chopp..." style={inp}/>
            </div>
            <div style={{display:"flex",gap:8}}>
              <button onClick={fecharDia} disabled={loading} style={{flex:2,background:"linear-gradient(135deg,#065f46,#10b981)",color:"#fff",border:"none",borderRadius:10,padding:"11px 0",fontWeight:700,fontSize:13,cursor:"pointer"}}>
                {loading?"Fechando...":"✅ Confirmar fechamento"}
              </button>
              <button onClick={()=>setConfirmando(false)} style={{flex:1,background:"#f0f0f0",color:"#555",border:"none",borderRadius:10,padding:"11px 0",fontWeight:600,fontSize:13,cursor:"pointer"}}>Cancelar</button>
            </div>
          </div>
        )}

      {msg&&<div style={{padding:"10px 14px",borderRadius:10,background:msg.tipo==="ok"?"#d1fae5":"#fee2e2",color:msg.tipo==="ok"?"#065f46":"#991b1b",fontSize:13,fontWeight:600}}>{msg.texto}</div>}

      {/* Histórico de fechamentos */}
      <div style={{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 10px rgba(0,0,0,0.07)"}}>
        <div style={{fontSize:13,fontWeight:700,color:"#333",marginBottom:12}}>📅 Histórico de fechamentos</div>
        {historico.length===0?(
          <div style={{textAlign:"center",padding:"20px 0",color:"#ccc",fontSize:13}}>Nenhum fechamento registrado ainda</div>
        ):historico.map(f=>(
          <div key={f._id} style={{borderBottom:"1px dashed #f0f0f0",paddingBottom:10,marginBottom:10}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer"}} onClick={()=>setAberto(aberto===f._id?null:f._id)}>
              <div>
                <div style={{fontWeight:700,fontSize:13}}>{new Date(f.data).toLocaleDateString("pt-BR",{weekday:"short",day:"2-digit",month:"2-digit",year:"2-digit"})}</div>
                <div style={{fontSize:11,color:"#888"}}>{f.pedidosDelivery} delivery · {f.vendasSalao} salão</div>
              </div>
              <div style={{display:"flex",alignItems:"center",gap:10}}>
                <div style={{fontWeight:800,fontSize:15,color:"#7b1a0a"}}>{fmtBR(f.totalGeral)}</div>
                <button onClick={e=>{e.stopPropagation();imprimirFechamento(f);}} style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"5px 8px",cursor:"pointer",fontSize:13}}>🖨️</button>
                <span style={{color:"#ddd",fontSize:14}}>{aberto===f._id?"▴":"▾"}</span>
              </div>
            </div>
            {aberto===f._id&&(
              <div style={{marginTop:10,paddingTop:10,borderTop:"1px solid #f5f5f5"}}>
                <div style={{display:"flex",gap:10,marginBottom:8}}>
                  <div style={{flex:1,background:"#f8f7f5",borderRadius:8,padding:"8px 10px"}}>
                    <div style={{fontSize:10,color:"#888"}}>🛵 Delivery</div>
                    <div style={{fontWeight:700,fontSize:13}}>{fmtBR(f.totalDelivery)}</div>
                  </div>
                  <div style={{flex:1,background:"#f8f7f5",borderRadius:8,padding:"8px 10px"}}>
                    <div style={{fontSize:10,color:"#888"}}>🍽️ Salão</div>
                    <div style={{fontWeight:700,fontSize:13}}>{fmtBR(f.totalSalao)}</div>
                  </div>
                </div>
                {f.deliverySemForma>0&&<div style={{fontSize:11,color:"#b45309",marginBottom:6}}>🛵 Delivery sem forma de pagamento informada: {fmtBR(f.deliverySemForma)}</div>}
                {f.porGarcom?.length>0&&(
                  <div style={{marginBottom:6}}>
                    <div style={{fontSize:10,color:"#888",marginBottom:4}}>Por garçom</div>
                    {f.porGarcom.map(g=>(
                      <div key={g.nome} style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"2px 0"}}>
                        <span>🧑‍🍳 {g.nome} ({g.vendas}x)</span><span style={{fontWeight:600}}>{fmtBR(g.total)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {f.caixa?.esperado!=null&&(
                  <div style={{background:"#faf9f8",borderRadius:8,padding:"8px 10px",marginBottom:6,fontSize:12}}>
                    <div style={{fontSize:10,color:"#888",marginBottom:4}}>💵 Gaveta</div>
                    <div style={{display:"flex",justifyContent:"space-between"}}><span>Abertura {fmtBR(f.caixa.abertura||0)} · dinheiro {fmtBR((f.caixa.dinheiroSalao||0)+(f.caixa.deliveryNaGaveta?(f.caixa.dinheiroDelivery||0):0))}{(f.caixa.reforcos||0)+(f.caixa.equipeDinheiro||0)>0?` · +${fmtBR((f.caixa.reforcos||0)+(f.caixa.equipeDinheiro||0))}`:""}{(f.caixa.retiradas||0)+(f.caixa.gastosDoCaixa||0)+(f.caixa.dinheiroDevolvido||0)>0?` · −${fmtBR((f.caixa.retiradas||0)+(f.caixa.gastosDoCaixa||0)+(f.caixa.dinheiroDevolvido||0))}`:""}</span></div>
                    <div style={{display:"flex",justifyContent:"space-between",fontWeight:700,marginTop:2}}><span>Esperado</span><span>{fmtBR(f.caixa.esperado)}</span></div>
                    {f.caixa.contado!=null
                      ? <div style={{display:"flex",justifyContent:"space-between",fontWeight:800,marginTop:2,color:Math.abs(f.caixa.diferenca)<0.005?"#065f46":f.caixa.diferenca>0?"#92400e":"#991b1b"}}><span>Contado {fmtBR(f.caixa.contado)}</span><span>{Math.abs(f.caixa.diferenca)<0.005?"✅ bateu":f.caixa.diferenca>0?`sobrou ${fmtBR(f.caixa.diferenca)}`:`faltou ${fmtBR(-f.caixa.diferenca)}`}</span></div>
                      : <div style={{color:"#888",marginTop:2}}>Gaveta não foi contada</div>}
                  </div>
                )}
                {f.obs&&<div style={{fontSize:11,color:"#888",fontStyle:"italic"}}>📝 {f.obs}</div>}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── ABA RELATÓRIOS ────────────────────────────────────────────

// ── DASHBOARD COM GRÁFICOS ────────────────────────────────────
// historicoSalao: vendas do salão do período E do período anterior (para o
// comparativo), vindas do servidor. O dia começa às 06:00 (dia operacional).
function DashboardCharts({ pedidos = [], historicoSalao = [], periodo, taxaEntrega = TAXA_ENTREGA_PADRAO }) {
  const dias = periodo === "hoje" ? 1 : periodo === "semana" ? 7 : 30;
  const agora = new Date();
  const dataInicio = inicioDoExpediente(agora); dataInicio.setDate(dataInicio.getDate() - dias + 1);

  // Filtra pedidos delivery entregues no período
  const pedidosEntregues = pedidos.filter(p => p.status === "entregue" && new Date(p.horario) >= dataInicio);

  // Vendas do salão no período
  const vendasSalao = historicoSalao.filter(v => new Date(v.fechamento) >= dataInicio);

  // ── VENDAS POR HORA (todas as 24h) ──
  const porHora = Array.from({ length: 24 }, (_, h) => ({ hora: h, valor: 0, qty: 0 }));
  pedidosEntregues.forEach(p => {
    const h = new Date(p.horario).getHours();
    const total = totalPedido(p, taxaEntrega);
    porHora[h].valor += total;
    porHora[h].qty += 1;
  });
  vendasSalao.forEach(v => {
    const h = new Date(v.fechamento).getHours();
    porHora[h].valor += v.total || 0;
    porHora[h].qty += 1;
  });
  const horaPico = porHora.reduce((m, c) => c.valor > m.valor ? c : m, porHora[0]);

  // ── VENDAS POR DIA DA SEMANA ──
  const diasSemana = ["Dom","Seg","Ter","Qua","Qui","Sex","Sáb"];
  // Dia da semana do expediente: a venda de 00:30 de sábado conta na sexta
  const diaSemanaOp = (d) => new Date(diaOperacional(new Date(d)) + "T12:00:00").getDay();
  const porDiaSemana = diasSemana.map(d => ({ dia: d, valor: 0, qty: 0 }));
  pedidosEntregues.forEach(p => {
    const d = diaSemanaOp(p.horario);
    const total = totalPedido(p, taxaEntrega);
    porDiaSemana[d].valor += total;
    porDiaSemana[d].qty += 1;
  });
  vendasSalao.forEach(v => {
    const d = diaSemanaOp(v.fechamento);
    porDiaSemana[d].valor += v.total || 0;
    porDiaSemana[d].qty += 1;
  });

  // ── COMPARATIVO ATUAL vs ANTERIOR ──
  const dataInicioAnterior = new Date(dataInicio); dataInicioAnterior.setDate(dataInicioAnterior.getDate() - dias);
  const pedidosAnt = pedidos.filter(p => p.status === "entregue" && new Date(p.horario) >= dataInicioAnterior && new Date(p.horario) < dataInicio);
  const vendasAnt = historicoSalao.filter(v => new Date(v.fechamento) >= dataInicioAnterior && new Date(v.fechamento) < dataInicio);
  const totalAtual = pedidosEntregues.reduce((s,p)=>s+totalPedido(p, taxaEntrega),0) + vendasSalao.reduce((s,v)=>s+(v.total||0),0);
  const totalAnt = pedidosAnt.reduce((s,p)=>s+totalPedido(p, taxaEntrega),0) + vendasAnt.reduce((s,v)=>s+(v.total||0),0);
  const variacao = totalAnt > 0 ? ((totalAtual - totalAnt) / totalAnt) * 100 : 0;

  // ── TOP ITENS ──
  const itensMap = {};
  [...pedidosEntregues, ...vendasSalao].forEach(p => {
    (p.itens||[]).forEach(it => {
      if (!itensMap[it.nome]) itensMap[it.nome] = { nome: it.nome, qty: 0, valor: 0 };
      itensMap[it.nome].qty += it.qty || 1;
      itensMap[it.nome].valor += (it.qty || 1) * it.preco;
    });
  });
  const topItens = Object.values(itensMap).sort((a,b) => b.qty - a.qty).slice(0, 8);

  // Máximos para escala
  const maxHora = Math.max(...porHora.map(h => h.valor), 1);
  const maxDia = Math.max(...porDiaSemana.map(d => d.valor), 1);
  const maxItem = Math.max(...topItens.map(i => i.qty), 1);

  const totalPedidos = pedidosEntregues.length + vendasSalao.length;
  const ticketMedio = totalPedidos > 0 ? totalAtual / totalPedidos : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Card de comparativo destacado */}
      <div style={{ background: "linear-gradient(135deg, #7b1a0a 0%, #c0392b 100%)", borderRadius: 16, padding: "18px 20px", color: "#fff", boxShadow: "0 4px 20px rgba(123,26,10,0.25)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <div style={{ fontSize: 10, opacity: 0.75, letterSpacing: 1.2, textTransform: "uppercase", fontWeight: 600 }}>{periodo === "hoje" ? "Hoje" : periodo === "semana" ? "Últimos 7 dias" : "Últimos 30 dias"}</div>
            <div className="serif-title" style={{ fontSize: 28, fontWeight: 700, marginTop: 4, lineHeight: 1.1 }}>{fmtBR(totalAtual)}</div>
            <div style={{ fontSize: 12, opacity: 0.85, marginTop: 4 }}>{totalPedidos} {totalPedidos === 1 ? "venda" : "vendas"} · ticket médio {fmtBR(ticketMedio)}</div>
          </div>
          <div style={{ textAlign: "right", background: "rgba(255,255,255,0.15)", borderRadius: 12, padding: "8px 12px", backdropFilter: "blur(8px)" }}>
            <div style={{ fontSize: 10, opacity: 0.8, marginBottom: 2 }}>vs {periodo === "hoje" ? "ontem" : "período anterior"}</div>
            <div style={{ fontWeight: 700, fontSize: 18, color: variacao >= 0 ? "#86efac" : "#fca5a5" }}>
              {variacao >= 0 ? "▲" : "▼"} {Math.abs(variacao).toFixed(1).replace(".", ",")}%
            </div>
            <div style={{ fontSize: 10, opacity: 0.7, marginTop: 1 }}>{fmtBR(totalAnt)}</div>
          </div>
        </div>
      </div>

      {/* Vendas por hora */}
      <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
          <div className="serif-title" style={{ fontSize: 15, fontWeight: 700, color: "#1a1a1a" }}>⏰ Horários mais movimentados</div>
          {horaPico.valor > 0 && <div style={{ fontSize: 11, color: "#f59e0b", fontWeight: 600, background: "#fef3c7", borderRadius: 8, padding: "3px 10px" }}>🔥 Pico: {String(horaPico.hora).padStart(2,"0")}h</div>}
        </div>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 120, padding: "0 0 4px" }}>
          {porHora.map((h, i) => {
            const alt = (h.valor / maxHora) * 100;
            const ehPico = h.hora === horaPico.hora && h.valor > 0;
            return (
              // A coluna precisa ter a altura do grafico: sem isso o "height: %" da
              // barra nao tinha referencia e toda barra ficava com 4px (grafico "vazio").
              <div key={i} style={{ flex: 1, height: "100%", display: "flex", flexDirection: "column", alignItems: "center", gap: 3, position: "relative" }} title={`${String(h.hora).padStart(2,"0")}h: ${fmtBR(h.valor)} (${h.qty} vendas)`}>
                <div style={{ flex: 1, width: "100%", display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
                  <div style={{ width: "85%", height: `${Math.max(alt, h.valor > 0 ? 4 : 0)}%`, background: ehPico ? "linear-gradient(180deg,#f59e0b,#d97706)" : h.valor > 0 ? "linear-gradient(180deg,#c0392b,#7b1a0a)" : "transparent", borderRadius: "4px 4px 0 0", transition: "height 0.6s ease", minHeight: h.valor > 0 ? 4 : 0 }} />
                </div>
                <div style={{ fontSize: 9, color: "#888", minHeight: 11, lineHeight: "11px" }}>{[0,6,12,18,23].includes(h.hora) ? h.hora + "h" : ""}</div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Vendas por dia da semana */}
      <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
        <div className="serif-title" style={{ fontSize: 15, fontWeight: 700, color: "#1a1a1a", marginBottom: 14 }}>📅 Vendas por dia da semana</div>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 8, height: 140 }}>
          {porDiaSemana.map((d, i) => {
            const alt = (d.valor / maxDia) * 100;
            const isHoje = i === diaSemanaOp(agora);
            return (
              <div key={i} style={{ flex: 1, height: "100%", display: "flex", flexDirection: "column", alignItems: "center", gap: 4 }}>
                <div style={{ fontSize: 10, color: d.valor > 0 ? "#7b1a0a" : "#ccc", fontWeight: 700, minHeight: 14 }}>{d.valor > 0 ? `R$${d.valor.toFixed(0)}` : "—"}</div>
                <div style={{ width: "100%", flex: 1, display: "flex", alignItems: "flex-end" }}>
                  <div style={{ width: "100%", height: `${Math.max(alt, d.valor > 0 ? 5 : 0)}%`, background: isHoje ? "linear-gradient(180deg,#f59e0b,#d97706)" : d.valor > 0 ? "linear-gradient(180deg,#c0392b,#7b1a0a)" : "#f0f0f0", borderRadius: "6px 6px 0 0", transition: "height 0.6s ease", minHeight: d.valor > 0 ? 6 : 6, boxShadow: isHoje ? "0 0 0 2px #f59e0b40" : "none" }} />
                </div>
                <div style={{ fontSize: 11, fontWeight: isHoje ? 700 : 500, color: isHoje ? "#f59e0b" : "#666" }}>{d.dia}</div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Top itens */}
      <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
        <div className="serif-title" style={{ fontSize: 15, fontWeight: 700, color: "#1a1a1a", marginBottom: 14 }}>🏆 Itens mais vendidos</div>
        {topItens.length === 0 ? (
          <div style={{ textAlign: "center", padding: 20, color: "#ccc", fontSize: 14 }}>Sem dados no período</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {topItens.map((it, i) => {
              const pct = (it.qty / maxItem) * 100;
              const medals = ["🥇","🥈","🥉"];
              return (
                <div key={i} style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{ width: 28, fontSize: 16, textAlign: "center", flexShrink: 0 }}>{medals[i] || `${i+1}.`}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 4 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: "#1a1a1a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.nome}</div>
                      <div style={{ fontSize: 12, color: "#888", marginLeft: 8, flexShrink: 0 }}>{it.qty}x · {fmtBR(it.valor)}</div>
                    </div>
                    <div style={{ height: 6, background: "#f5f5f5", borderRadius: 3, overflow: "hidden" }}>
                      <div style={{ height: "100%", width: `${pct}%`, background: i < 3 ? "linear-gradient(90deg,#f59e0b,#d97706)" : "linear-gradient(90deg,#c0392b,#7b1a0a)", borderRadius: 3, transition: "width 0.6s ease" }} />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Cards de métricas extras */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
        <Metrica icon="🛵" label="Delivery" valor={pedidosEntregues.length + " " + (pedidosEntregues.length === 1 ? "pedido" : "pedidos")} cor="#10b981" />
        <Metrica icon="🍽️" label="Salão" valor={vendasSalao.length + " " + (vendasSalao.length === 1 ? "venda" : "vendas")} cor="#3b82f6" />
        <Metrica icon="💵" label="Ticket médio" valor={fmtBR(ticketMedio)} cor="#f59e0b" />
      </div>
    </div>
  );
}

// ── GASTOS DA LOJA E RELATÓRIO DO MÊS ─────────────────────────
// A dona lança o que saiu (tipo + valor) e, no fim do mês, vê tudo que
// entrou e tudo que saiu num lugar só. Só o 9999 enxerga isto.
const TIPOS_GASTO = ["Mercadoria / carnes", "Bebidas", "Pães e insumos", "Carvão / gás", "Funcionários", "Entregador / motoboy", "Aluguel", "Energia", "Água", "Internet / telefone", "Embalagens / descartáveis", "Manutenção", "Impostos / taxas", "Marketing", "Outro"];
const MESES_NOME = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
const fmtBR = (v) => "R$ " + (Number(v) || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const mesAtual = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); };
const hojeISO = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const rotuloMes = (m) => { const [a, mm] = String(m).split("-"); return (MESES_NOME[Number(mm) - 1] || mm) + " de " + a; };
const mudarMes = (m, delta) => { const [a, mm] = String(m).split("-").map(Number); const d = new Date(a, mm - 1 + delta, 1); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); };
const fmtDataBR = (iso) => { const [a, m, d] = String(iso).slice(0, 10).split("-"); return `${d}/${m}/${a}`; };
// Dia em Brasília (UTC-3, sem horário de verão) de uma data vinda do servidor
const diaBR = (d) => new Date(new Date(d).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10);

// Período de relatório: semana (segunda a domingo), mês ou ano, a partir de um dia
const isoDia = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const diaDe = (iso) => { const [a, m, d] = String(iso).split("-").map(Number); return new Date(a, m - 1, d, 12); };
function segundaDe(iso) { const d = diaDe(iso); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d; }
function consultaPeriodo(modo, ref) {
  if (modo === "dia") return "dia=" + String(ref).slice(0, 10);
  if (modo === "semana") return "semana=" + isoDia(segundaDe(ref));
  if (modo === "ano") return "ano=" + String(ref).slice(0, 4);
  return "mes=" + String(ref).slice(0, 7);
}
function moverPeriodo(modo, ref, delta) {
  const d = diaDe(ref);
  if (modo === "dia") d.setDate(d.getDate() + delta);
  else if (modo === "semana") d.setDate(d.getDate() + 7 * delta);
  else if (modo === "ano") d.setFullYear(d.getFullYear() + delta, 0, 1);
  else d.setMonth(d.getMonth() + delta, 1);
  return isoDia(d);
}
function rotuloPeriodo(modo, ref) {
  if (modo === "ano") return "Ano de " + String(ref).slice(0, 4);
  if (modo === "mes") return rotuloMes(String(ref).slice(0, 7));
  if (modo === "dia") {
    const d = diaDe(ref);
    const nome = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"][d.getDay()];
    return `${String(ref).slice(0, 10) === hojeISO() ? "Hoje" : nome}, ${fmtDataBR(ref)}`;
  }
  const seg = segundaDe(ref), dom = new Date(seg); dom.setDate(seg.getDate() + 6);
  const f = (d) => `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
  return `Semana ${f(seg)} a ${f(dom)}/${dom.getFullYear()}`;
}
function NavPeriodo({ modo, ref_, setRef }) {
  const b = { background: "#fff", border: "1.5px solid #e0e0e0", borderRadius: 10, width: 40, height: 40, fontSize: 18, cursor: "pointer", color: "#7b1a0a", fontWeight: 800, flexShrink: 0 };
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 12 }}>
      <button onClick={() => setRef(moverPeriodo(modo, ref_, -1))} style={b} aria-label="Anterior">‹</button>
      <div style={{ fontWeight: 800, fontSize: 15, color: "#333", minWidth: 180, textAlign: "center" }}>{rotuloPeriodo(modo, ref_)}</div>
      <button onClick={() => setRef(moverPeriodo(modo, ref_, 1))} style={b} aria-label="Próximo">›</button>
    </div>
  );
}

// Entre datas (pedido dos donos, 04/11/2026): digita ou escolhe no calendário
// do celular (input de data), com atalhos. de/ate em AAAA-MM-DD, os dois inclusos.
const somarDias = (iso, n) => { const d = diaDe(iso); d.setDate(d.getDate() + n); return isoDia(d); };
const rotuloDatas = (de, ate) => (de === ate ? `Dia ${fmtDataBR(de)}` : `De ${fmtDataBR(de)} a ${fmtDataBR(ate)}`);
const inicioDoMes = (iso) => String(iso).slice(0, 8) + "01";
function SeletorDatas({ de, ate, onMudar }) {
  const hoje = hojeISO();
  const fimMesPassado = somarDias(inicioDoMes(hoje), -1);
  const atalhos = [["Hoje", hoje, hoje], ["Ontem", somarDias(hoje, -1), somarDias(hoje, -1)], ["7 dias", somarDias(hoje, -6), hoje], ["30 dias", somarDias(hoje, -29), hoje], ["Este mês", inicioDoMes(hoje), hoje], ["Mês passado", inicioDoMes(fimMesPassado), fimMesPassado]];
  // Enquanto digita o ano, o campo passa por 0002, 0020...: só vale de 2000 em diante.
  // De depois do Até (ou o contrário) puxa o outro junto.
  const mudar = (campo, v) => {
    if (!/^20\d\d-\d\d-\d\d$/.test(v)) return;
    if (campo === "de") onMudar(v, v > ate ? v : ate);
    else onMudar(v < de ? v : de, v);
  };
  const inp = { display: "block", width: "100%", marginTop: 3, padding: "9px 8px", border: "1.5px solid #e0e0e0", borderRadius: 10, fontSize: 14, color: "#333", background: "#fff", boxSizing: "border-box", fontFamily: "inherit" };
  return (
    <div style={{ background: "#fff", borderRadius: 12, padding: 10, boxShadow: "0 2px 8px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 8 }}>
        <label style={{ flex: 1, minWidth: 0, fontSize: 11, color: "#888", fontWeight: 700 }}>De<input type="date" value={de} max={hoje} onChange={e => mudar("de", e.target.value)} style={inp} /></label>
        <label style={{ flex: 1, minWidth: 0, fontSize: 11, color: "#888", fontWeight: 700 }}>Até<input type="date" value={ate} max={hoje} onChange={e => mudar("ate", e.target.value)} style={inp} /></label>
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {atalhos.map(([l, a, b]) => {
          const ativo = de === a && ate === b;
          return <button key={l} onClick={() => onMudar(a, b)} style={{ padding: "6px 11px", borderRadius: 20, border: "none", cursor: "pointer", fontSize: 12, fontWeight: ativo ? 700 : 500, background: ativo ? "#7b1a0a" : "#f0f0f0", color: ativo ? "#fff" : "#555" }}>{l}</button>;
        })}
      </div>
    </div>
  );
}

function NavMes({ mes, setMes }) {
  const b = { background: "#fff", border: "1.5px solid #e0e0e0", borderRadius: 10, width: 40, height: 40, fontSize: 18, cursor: "pointer", color: "#7b1a0a", fontWeight: 800 };
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 12 }}>
      <button onClick={() => setMes(mudarMes(mes, -1))} style={b} aria-label="Mês anterior">‹</button>
      <div style={{ fontWeight: 800, fontSize: 16, color: "#333", minWidth: 170, textAlign: "center" }}>{rotuloMes(mes)}</div>
      <button onClick={() => setMes(mudarMes(mes, 1))} style={b} aria-label="Próximo mês">›</button>
    </div>
  );
}

function LancamentoGastos({ mes, setMes }) {
  const vazio = () => ({ data: hojeISO(), tipo: TIPOS_GASTO[0], tipoOutro: "", valor: "", descricao: "", doCaixa: false });
  const [lista, setLista] = useState([]);
  const [carregando, setCarregando] = useState(false);
  const [form, setForm] = useState(vazio);
  const [editando, setEditando] = useState(null);
  const [salvando, setSalvando] = useState(false);
  const [msg, setMsg] = useState(null);
  const topo = useRef(null);
  const aviso = (texto, tipo = "ok") => { setMsg({ texto, tipo }); setTimeout(() => setMsg(null), 3500); };

  async function carregar(m = mes) {
    setCarregando(true);
    try { const r = await authFetch(BACKEND_URL + "/despesas?mes=" + m); if (r.ok) setLista(await r.json()); }
    catch { aviso("Sem conexão para carregar os gastos.", "erro"); }
    setCarregando(false);
  }
  useEffect(() => { carregar(mes); }, [mes]);

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  async function salvar() {
    const valor = parseMoedaGlobal(form.valor);
    const tipo = form.tipo === "Outro" ? form.tipoOutro.trim() : form.tipo;
    if (!tipo) return aviso("Escreva o tipo do gasto.", "erro");
    if (!(valor > 0)) return aviso("Informe o valor (ex.: 35,90).", "erro");
    if (!form.data) return aviso("Informe a data.", "erro");
    setSalvando(true);
    try {
      // Gasto de hoje leva a hora de agora: assim cai no período de caixa
      // aberto (a conferência da gaveta conta por instante, não por dia).
      const data = form.data === hojeISO() ? new Date().toISOString() : form.data + "T12:00:00-03:00";
      const corpo = { data, tipo, valor, descricao: form.descricao.trim(), doCaixa: !!form.doCaixa };
      const r = await authFetch(BACKEND_URL + (editando ? "/despesas/" + editando : "/despesas"), {
        method: editando ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corpo),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { aviso(d.erro || "Não foi possível salvar.", "erro"); setSalvando(false); return; }
      aviso(editando ? "Gasto alterado." : `Gasto lançado: ${tipo}, ${fmtBR(valor)}.`);
      setEditando(null);
      setForm(f => ({ ...vazio(), data: f.data }));
      const mesDoGasto = form.data.slice(0, 7);
      if (mesDoGasto !== mes) setMes(mesDoGasto); else carregar(mes);
    } catch { aviso("Sem conexão. Tente de novo.", "erro"); }
    setSalvando(false);
  }
  function editar(d) {
    const tipoConhecido = TIPOS_GASTO.includes(d.tipo);
    setEditando(d._id);
    setForm({ data: diaBR(d.data), tipo: tipoConhecido ? d.tipo : "Outro", tipoOutro: tipoConhecido ? "" : d.tipo, valor: moedaDeNumero(d.valor), descricao: d.descricao || "", doCaixa: !!d.doCaixa });
    topo.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  async function excluir(d) {
    if (!window.confirm(`Excluir o gasto "${d.tipo}" de ${fmtBR(d.valor)} (${fmtDataBR(diaBR(d.data))})?`)) return;
    try {
      const r = await authFetch(BACKEND_URL + "/despesas/" + d._id, { method: "DELETE" });
      if (!r.ok) { const e = await r.json().catch(() => ({})); aviso(e.erro || "Não foi possível excluir.", "erro"); return; }
      setLista(l => l.filter(x => x._id !== d._id));
      if (editando === d._id) { setEditando(null); setForm(vazio()); }
      aviso("Gasto excluído.");
    } catch { aviso("Sem conexão. Tente de novo.", "erro"); }
  }

  const total = lista.reduce((s, d) => s + (Number(d.valor) || 0), 0);
  const inp = { width: "100%", padding: "11px 12px", border: "1.5px solid #e0e0e0", borderRadius: 10, fontSize: 15, color: "#333", outline: "none", boxSizing: "border-box", background: "#fff" };
  const lbl = { fontSize: 11, color: "#888", marginBottom: 4, fontWeight: 600 };
  // Agrupa por dia para a lista ficar legível
  const porDia = [];
  for (const d of lista) { const k = diaBR(d.data); let g = porDia.find(x => x.dia === k); if (!g) { g = { dia: k, itens: [] }; porDia.push(g); } g.itens.push(d); }

  return (
    <div ref={topo} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <NavMes mes={mes} setMes={setMes} />

      {/* Lançar */}
      <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)", border: editando ? "1.5px solid #f59e0b" : "1.5px solid transparent" }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 10 }}>{editando ? "✏️ Alterar gasto" : "💸 Lançar gasto"}</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <div style={{ flex: "2 1 180px" }}>
            <div style={lbl}>Tipo</div>
            <select value={form.tipo} onChange={e => set("tipo", e.target.value)} style={inp}>
              {TIPOS_GASTO.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
          {form.tipo === "Outro" && (
            <div style={{ flex: "2 1 180px" }}>
              <div style={lbl}>Qual?</div>
              <input value={form.tipoOutro} onChange={e => set("tipoOutro", e.target.value)} placeholder="ex.: Uniformes" maxLength={40} style={inp} />
            </div>
          )}
          <div style={{ flex: "1 1 120px" }}>
            <div style={lbl}>Valor (R$)</div>
            <InputDinheiro value={form.valor} onChange={v => set("valor", v)} style={{ ...inp, fontWeight: 700, fontSize: 17 }} />
          </div>
          <div style={{ flex: "1 1 140px" }}>
            <div style={lbl}>Data</div>
            <input type="date" value={form.data} onChange={e => set("data", e.target.value)} style={inp} />
          </div>
        </div>
        <div style={{ marginTop: 10 }}>
          <div style={lbl}>Descrição (opcional)</div>
          <input value={form.descricao} onChange={e => set("descricao", e.target.value)} placeholder="ex.: 20 kg de alcatra no Zé" maxLength={200} style={inp} onKeyDown={e => { if (e.key === "Enter") salvar(); }} />
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, fontSize: 13, color: "#555", cursor: "pointer" }}>
          <input type="checkbox" checked={!!form.doCaixa} onChange={e => set("doCaixa", e.target.checked)} style={{ width: 18, height: 18 }} />
          <span>💵 Pago com dinheiro da gaveta <span style={{ color: "#999" }}>(sai da conferência do caixa)</span></span>
        </label>
        <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          <button onClick={salvar} disabled={salvando} style={{ flex: 2, minWidth: 160, background: "linear-gradient(135deg,#7b1a0a,#c0392b)", color: "#fff", border: "none", borderRadius: 10, padding: "13px 0", fontWeight: 800, fontSize: 15, cursor: "pointer", opacity: salvando ? 0.6 : 1 }}>
            {salvando ? "Salvando..." : editando ? "💾 Salvar alteração" : "➕ Lançar gasto"}
          </button>
          {editando && <button onClick={() => { setEditando(null); setForm(vazio()); }} style={{ flex: 1, background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "13px 0", fontWeight: 700, fontSize: 14, cursor: "pointer" }}>Cancelar</button>}
        </div>
        {msg && <div style={{ marginTop: 10, padding: "9px 12px", borderRadius: 9, fontSize: 13, background: msg.tipo === "erro" ? "#fee2e2" : "#d1fae5", color: msg.tipo === "erro" ? "#991b1b" : "#065f46", fontWeight: 600 }}>{msg.texto}</div>}
      </div>

      {/* Lista do mês */}
      <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 10 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>Gastos de {rotuloMes(mes)}</div>
          <div style={{ fontWeight: 800, fontSize: 16, color: "#b91c1c" }}>{fmtBR(total)}</div>
        </div>
        {carregando && lista.length === 0 ? <div style={{ color: "#888", fontSize: 13 }}>Carregando...</div>
          : lista.length === 0 ? <div style={{ color: "#888", fontSize: 13, textAlign: "center", padding: "14px 0" }}>Nenhum gasto lançado neste mês.</div>
          : porDia.map(g => (
            <div key={g.dia} style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase", letterSpacing: 0.5, margin: "6px 0 4px" }}>{fmtDataBR(g.dia)}</div>
              {g.itens.map(d => (
                <div key={d._id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 0", borderBottom: "1px solid #f3f3f3" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: 14, color: "#333" }}>{d.tipo}{d.doCaixa && <span title="Pago com dinheiro da gaveta" style={{ marginLeft: 6, fontSize: 10, background: "#fef3c7", color: "#92400e", borderRadius: 6, padding: "1px 6px", fontWeight: 700 }}>💵 gaveta</span>}</div>
                    {d.descricao && <div style={{ fontSize: 12, color: "#888", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.descricao}</div>}
                  </div>
                  <div style={{ fontWeight: 800, fontSize: 15, color: "#b91c1c", whiteSpace: "nowrap" }}>{fmtBR(d.valor)}</div>
                  <button onClick={() => editar(d)} title="Alterar" style={{ background: "#f5f5f5", border: "none", borderRadius: 8, width: 34, height: 34, cursor: "pointer", fontSize: 14 }}>✏️</button>
                  <button onClick={() => excluir(d)} title="Excluir" style={{ background: "#fee2e2", border: "none", borderRadius: 8, width: 34, height: 34, cursor: "pointer", fontSize: 14 }}>🗑️</button>
                </div>
              ))}
            </div>
          ))}
      </div>
    </div>
  );
}

// ── RELATÓRIO DA EQUIPE ───────────────────────────────────────
// Consumo de donos e funcionários, por nome. Dono paga o custo; funcionário
// paga o cardápio com R$ 2 de desconto por espeto (o valor do funcionário
// pode ser corrigido à mão). Fica fora do caixa: é o acerto com a equipe.
// ── RELATÓRIO DE FORMAÇÃO DE PREÇOS ───────────────────────────
// Pedido da equipe (23/10/2026): ver o Formador de Preço de todos os produtos
// de uma vez, sem abrir item por item no Estoque. Mesmas contas do Formador:
// custo por venda = custo da unidade x consumo por venda; margem real =
// (preço − custo) / preço; sugerido = custo / (1 − meta), subindo para o
// próximo R$ 0,50. Só leitura: custo e meta se mudam no Estoque.
const SITUACAO_PRECO = {
  ok:         { txt: "✅ Na meta",                 cor: "#065f46", bg: "#d1fae5" },
  atencao:    { txt: "⚠️ Perto do limite",          cor: "#92400e", bg: "#fef3c7" },
  abaixo:     { txt: "🚨 Abaixo da meta",           cor: "#991b1b", bg: "#fee2e2" },
  prejuizo:   { txt: "🚨 Custo maior que o preço",  cor: "#991b1b", bg: "#fee2e2" },
  semmeta:    { txt: "Sem margem desejada",         cor: "#555",    bg: "#f3f4f6" },
  semref:     { txt: "Poucos produtos na categoria para comparar", cor: "#555", bg: "#f3f4f6" },
  semcusto:   { txt: "Sem custo cadastrado",        cor: "#92400e", bg: "#fff7ed" },
  semvinculo: { txt: "Sem item no estoque",         cor: "#555",    bg: "#f3f4f6" },
};
// Com o que comparar (pedido dos donos, 04/11/2026): a margem desejada de
// quase todos os itens tinha sido preenchida a partir do preço de hoje, então
// tudo saía "na meta" e o relatório não mostrava quem pode subir. Margem
// típica da categoria = a do meio (mediana), com pelo menos 3 produtos com custo.
const BASES_PRECO = [["item", "Meta de cada item"], ["categoria", "Típica da categoria"], ["unica", "Uma meta para todos"]];
const mediana = (v) => { const s = [...v].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
function RelatorioPrecos() {
  const [cardapio, setCardapio] = useState(null);
  const [estoque, setEstoque] = useState(null);
  const [vendas30, setVendas30] = useState(null);  // nome (minúsculo) -> vendidos nos últimos 30 dias
  const [erro, setErro] = useState("");
  const [busca, setBusca] = useState("");
  const [cat, setCat] = useState("todos");
  const [filtro, setFiltro] = useState("todos");   // todos | subir | ok | semcusto
  const [base, setBase] = useState("item");        // item | categoria | unica
  const [metaUnicaTxt, setMetaUnicaTxt] = useState("50");
  const [verComo, setVerComo] = useState(false);    // quadro "Como é calculado"
  async function carregar() {
    setErro("");
    try {
      const [rc, re] = await Promise.all([authFetch(BACKEND_URL + "/cardapio"), authFetch(BACKEND_URL + "/estoque")]);
      if (!rc.ok || !re.ok) { setErro("Não foi possível carregar os preços."); return; }
      setCardapio(await rc.json()); setEstoque(await re.json());
    } catch { setErro("Sem conexão."); return; }
    // Quanto cada produto vendeu nos últimos 30 dias (salão + delivery), para
    // estimar quanto o preço sugerido traria a mais por mês
    try {
      const r = await authFetch(`${BACKEND_URL}/relatorio/itens?de=${new Date(Date.now() - 30 * 86400000).toISOString()}&ate=${new Date().toISOString()}`);
      if (r.ok) {
        const d = await r.json(), m = {};
        for (const i of d.itens || []) if (i.unidade === "un") m[String(i.nome).trim().toLowerCase()] = i.vendido;
        setVendas30(m);
      }
    } catch { /* sem o ganho por mês */ }
  }
  useEffect(() => { carregar(); }, []);

  const low = (x) => String(x || "").trim().toLowerCase();
  const pct = (v) => (v === null || v === undefined ? "—" : (Math.round(v * 10) / 10).toFixed(1).replace(".", ",") + "%");
  const metaUnica = parsePct(metaUnicaTxt);
  const metaUnicaOk = metaUnica > 0 && metaUnica < 100;
  // Preço, custo e margem de hoje de cada produto
  const brutas = (cardapio || []).filter(i => i.ativo !== false).map(i => {
    const est = (estoque || []).find(e => (e.cardapioNomes || []).some(n => low(n) === low(i.nome)));
    const preco = Number(i.preco) || 0;
    const custo = est ? (Number(est.custoPorUnidade) || 0) * (Number(est.consumoPorVenda) || 1) : 0;
    const metaItem = Number(est?.margemDesejada) || 0;
    return { item: i, est, preco, custo: custo > 0 ? custo : null, margem: custo > 0 && preco > 0 ? ((preco - custo) / preco) * 100 : null, metaItem: metaItem > 0 && metaItem < 100 ? metaItem : null };
  });
  const margensDa = {};
  for (const l of brutas) if (l.margem !== null) (margensDa[l.item.categoria] ||= []).push(l.margem);
  const tipicaDa = (c) => (margensDa[c]?.length >= 3 ? mediana(margensDa[c]) : null);
  const linhas = brutas.map(l => {
    const { est, preco, custo, margem } = l;
    const meta = base === "unica" ? (metaUnicaOk ? metaUnica : null) : base === "categoria" ? tipicaDa(l.item.categoria) : l.metaItem;
    const lucro = custo !== null ? preco - custo : null;
    const sugerido = custo !== null && meta !== null ? Math.ceil((custo / (1 - meta / 100)) * 2 - 1e-9) / 2 : null;
    let situacao = "semvinculo";
    if (est && custo === null) situacao = "semcusto";
    else if (est) {
      if (custo >= preco) situacao = "prejuizo";
      else if (meta === null) situacao = base === "categoria" ? "semref" : "semmeta";
      else if (margem >= meta) situacao = "ok";
      else if (margem >= meta * 0.8) situacao = "atencao";
      else situacao = "abaixo";
    }
    const sobe = sugerido !== null && sugerido - preco >= 0.01 ? sugerido - preco : 0;
    const vendidos = vendas30 ? vendas30[low(l.item.nome)] || 0 : null;
    return { ...l, lucro, markup: custo !== null ? (lucro / custo) * 100 : null, meta, metaMarkup: meta !== null ? markupDeMargem(meta) : null, sugerido, sobe, vendidos, ganhoMes: sobe && vendidos ? sobe * vendidos : 0, situacao, lanche: ehLanche(l.item) };
  });
  const podeSubir = (l) => ["atencao", "abaixo", "prejuizo"].includes(l.situacao);
  const semCusto = (l) => ["semcusto", "semvinculo"].includes(l.situacao);
  const visiveis = linhas
    .filter(l => cat === "todos" || l.item.categoria === cat)
    .filter(l => filtro === "todos" || (filtro === "subir" ? podeSubir(l) : filtro === "ok" ? l.situacao === "ok" : semCusto(l)))
    .filter(l => !busca.trim() || low(l.item.nome).includes(low(busca)));
  const categorias = ordenarCategorias(linhas.map(l => l.item.categoria));
  const comCusto = linhas.filter(l => l.margem !== null);
  const margemMedia = comCusto.length ? comCusto.reduce((t, l) => t + l.margem, 0) / comCusto.length : null;
  const ganhoTotal = linhas.filter(podeSubir).reduce((t, l) => t + l.ganhoMes, 0);
  // Meta igual (menos de 1 ponto) à margem de hoje: foi preenchida pelo preço atual
  const comMetaItem = brutas.filter(l => l.metaItem !== null && l.margem !== null);
  const copiadas = comMetaItem.filter(l => Math.abs(l.margem - l.metaItem) < 1).length;
  const baseTxt = base === "unica" ? `uma meta de ${pct(metaUnica)} para todos` : base === "categoria" ? "a margem típica de cada categoria" : "a margem desejada de cada item";
  const ordenarSubir = (ls) => [...ls].sort((a, b) => b.ganhoMes - a.ganhoMes || b.sobe - a.sobe || String(a.item.nome).localeCompare(String(b.item.nome), "pt-BR", { sensitivity: "base" }));

  function imprimir() {
    const win = abrirJanelaImpressao("width=1000,height=900");
    if (!win) return;
    const tr = (l) => `<tr><td>${l.item.nome}${l.lanche ? " <i>(base)</i>" : ""}</td><td class="n">${fmtBR(l.preco)}</td><td class="n">${l.custo !== null ? fmtBR(l.custo) : "—"}</td><td class="n">${l.lucro !== null ? fmtBR(l.lucro) : "—"}</td><td class="n">${pct(l.margem)}</td><td class="n">${pct(l.markup)}</td><td class="n">${l.meta !== null ? `${pct(l.meta)} / ${pct(l.metaMarkup)}` : "—"}</td><td class="n">${l.sobe ? fmtBR(l.sugerido) : "—"}</td><td class="n">${l.vendidos ?? "—"}</td><td class="n">${l.ganhoMes ? "+" + fmtBR(l.ganhoMes) : "—"}</td><td>${SITUACAO_PRECO[l.situacao].txt.replace(/^[^\p{L}]+/u, "")}</td></tr>`;
    const corpo = filtro === "subir"
      ? ordenarSubir(visiveis).map(tr).join("")
      : categorias.filter(c => c !== "todos").map(c => { const ls = visiveis.filter(l => l.item.categoria === c); return ls.length ? `<tr class="c"><td colspan="11">${c}${base === "categoria" && tipicaDa(c) !== null ? ` · margem típica ${pct(tipicaDa(c))}` : ""}</td></tr>` + ls.map(tr).join("") : ""; }).join("");
    win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Formação de preços</title>
      <style>body{font-family:Arial,sans-serif;padding:20px;color:#222;font-size:11.5px}h1{font-size:18px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin-top:12px}td,th{padding:5px 5px;border-bottom:1px solid #e5e5e5;text-align:left}td.n,th.n{text-align:right;white-space:nowrap}tr.c td{background:#f3f3f3;font-weight:bold;border-top:2px solid #999}@media print{button{display:none}}</style></head><body>
      <h1>Império dos Espetos — Formação de preços${filtro === "subir" ? ": podem subir" : ""}</h1><div style="color:#666">gerado em ${new Date().toLocaleString("pt-BR")} · comparando com ${baseTxt} · margem = lucro ÷ preço · markup = lucro ÷ custo · sugerido = preço para chegar na meta${ganhoTotal > 0 ? ` · subindo os que estão abaixo para o sugerido: +${fmtBR(ganhoTotal)} por mês, pelas vendas dos últimos 30 dias` : ""}</div>
      <table><tr><th>Produto</th><th class="n">Preço</th><th class="n">Custo</th><th class="n">Lucro</th><th class="n">Margem real</th><th class="n">Markup real</th><th class="n">Meta (margem / markup)</th><th class="n">Sugerido</th><th class="n">Vendidos 30 dias</th><th class="n">A mais por mês</th><th>Situação</th></tr>${corpo}</table>
      <br><button onclick="window.print()" style="padding:10px 18px;font-size:14px">🖨️ Imprimir / salvar PDF</button></body></html>`);
    win.document.close();
  }
  function baixarCsv() {
    const num = (v) => (v === null || v === undefined ? "" : (Number(v) || 0).toFixed(2).replace(".", ","));
    const ls = [["Comparando com", baseTxt], [],
      ["Categoria", "Produto", "Preço", "Custo por venda", "Lucro por venda", "Margem real (%)", "Markup real (%)", "Meta usada: margem (%)", "Meta usada: markup (%)", "Preço sugerido", "Vendidos (30 dias)", "A mais por mês com o sugerido", "Situação"],
      ...(filtro === "subir" ? ordenarSubir(visiveis) : visiveis).map(l => [l.item.categoria, l.item.nome + (l.lanche ? " (base)" : ""), num(l.preco), num(l.custo), num(l.lucro), num(l.margem), num(l.markup), num(l.meta), num(l.metaMarkup), l.sobe ? num(l.sugerido) : "", l.vendidos ?? "", l.ganhoMes ? num(l.ganhoMes) : "", SITUACAO_PRECO[l.situacao].txt.replace(/^[^\p{L}]+/u, "")])];
    const csv = "\ufeff" + ls.map(l => l.map(x => `"${String(x).replace(/"/g, '""')}"`).join(";")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" })); a.download = "formacao-de-precos.csv"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  const card = { background: "#fff", borderRadius: 14, padding: 14, boxShadow: "0 2px 10px rgba(0,0,0,0.07)" };
  const chip = (ativo) => ({ whiteSpace: "nowrap", padding: "6px 12px", borderRadius: 20, border: "none", cursor: "pointer", fontSize: 12, fontWeight: ativo ? 700 : 500, background: ativo ? "#7b1a0a" : "#f0f0f0", color: ativo ? "#fff" : "#555" });
  const linhaProduto = (l, comCategoria = false) => {
    const st = SITUACAO_PRECO[l.situacao];
    const corMargem = l.situacao === "ok" ? "#065f46" : ["abaixo", "prejuizo"].includes(l.situacao) ? "#b91c1c" : l.situacao === "atencao" ? "#b45309" : "#555";
    return (
      <div key={l.item.id} style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "9px 0", borderTop: "1px solid #f3f3f3" }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontWeight: 700, fontSize: 13.5, color: "#222" }}>{l.item.nome}{comCategoria && <span style={{ fontWeight: 400, color: "#999", fontSize: 11.5 }}> · {l.item.categoria}</span>}</div>
          <div style={{ fontSize: 12, color: "#555", marginTop: 1 }}>Venda <strong>{fmtBR(l.preco)}</strong>{l.custo !== null && <> · Custo {fmtBR(l.custo)} · Lucro <strong style={{ color: l.lucro >= 0 ? "#065f46" : "#b91c1c" }}>{fmtBR(l.lucro)}</strong></>}</div>
          {l.vendidos !== null && l.est && <div style={{ fontSize: 11.5, color: "#888", marginTop: 1 }}>{l.vendidos ? `Vendeu ${l.vendidos} nos últimos 30 dias` : "Não vendeu nos últimos 30 dias"}</div>}
          {l.lanche && <div style={{ fontSize: 11, color: "#888" }}>Lanche: o custo é só da base; o espeto escolhido soma no preço e no custo.</div>}
          <span style={{ display: "inline-block", marginTop: 4, fontSize: 10.5, fontWeight: 700, borderRadius: 6, padding: "2px 7px", background: st.bg, color: st.cor }}>{st.txt}</span>
        </div>
        <div style={{ textAlign: "right", flexShrink: 0 }}>
          <div style={{ fontWeight: 800, fontSize: 16, color: corMargem }}>{pct(l.margem)}</div>
          <div style={{ fontSize: 11, color: "#888" }}>margem{l.markup !== null ? ` · markup ${pct(l.markup)}` : ""}</div>
          {l.meta !== null && <div style={{ fontSize: 11, color: "#888" }}>meta {pct(l.meta)} (markup {pct(l.metaMarkup)})</div>}
          {/* Só quando o preço não alcança a meta: sugerir baixar confundia */}
          {l.sobe > 0 && <div style={{ fontSize: 11.5, color: "#b91c1c", fontWeight: 700, marginTop: 2 }}>sugerido {fmtBR(l.sugerido)}</div>}
          {l.ganhoMes > 0 && <div style={{ fontSize: 11, color: "#065f46", fontWeight: 700 }}>+{fmtBR(l.ganhoMes)}/mês</div>}
        </div>
      </div>
    );
  };
  if (erro) return <div style={{ background: "#fee2e2", color: "#991b1b", borderRadius: 10, padding: "10px 12px", fontSize: 13 }}>{erro} <button onClick={carregar} style={{ marginLeft: 8 }}>Tentar de novo</button></div>;
  if (!cardapio || !estoque) return <div style={{ color: "#888", fontSize: 13, textAlign: "center" }}>Carregando...</div>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <Metrica icon="🏷️" label="Produtos" valor={linhas.length} sub={`${comCusto.length} com custo`} cor="#7b1a0a" />
        <Metrica icon="✅" label="Na meta" valor={linhas.filter(l => l.situacao === "ok").length} cor="#10b981" />
        <Metrica icon="💡" label="Podem subir" valor={linhas.filter(podeSubir).length} sub={ganhoTotal > 0 ? `+${fmtBR(ganhoTotal)}/mês` : null} cor="#ef4444" />
        <Metrica icon="📦" label="Sem custo" valor={linhas.filter(semCusto).length} cor="#f59e0b" />
        <Metrica icon="📊" label="Margem média" valor={pct(margemMedia)} sub="dos que têm custo" cor="#0891b2" />
      </div>

      {/* Com o que comparar a margem de cada produto */}
      <div style={{ ...card, padding: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#555", marginBottom: 6 }}>Comparar a margem com:</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {BASES_PRECO.map(([k, l]) => <button key={k} onClick={() => setBase(k)} style={chip(base === k)}>{l}</button>)}
        </div>
        {base === "unica" && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12.5, color: "#555" }}>Margem de</span>
            <input value={metaUnicaTxt} inputMode="decimal" onChange={e => { const m = e.target.value.replace(/[^\d.,]/g, "").replace(".", ",").match(/^(\d{0,2})(,\d{0,2})?/); setMetaUnicaTxt(m ? m[1] + (m[2] || "") : ""); }}
              style={{ width: 64, padding: "7px 8px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 14, fontWeight: 700, textAlign: "center", color: "#333", background: "#fff" }} />
            <span style={{ fontSize: 12.5, color: "#555" }}>%{metaUnicaOk ? ` = markup ${pct(markupDeMargem(metaUnica))}` : ""}</span>
            {!metaUnicaOk && <span style={{ fontSize: 11.5, color: "#b91c1c" }}>use de 1 a 99</span>}
          </div>
        )}
        <div style={{ fontSize: 11.5, color: "#888", marginTop: 6, lineHeight: 1.5 }}>
          {base === "item" && "A margem desejada que está no Formador de Preço de cada item (Estoque → item)."}
          {base === "categoria" && "A margem do meio da categoria: metade dos produtos dela ganha mais, metade menos. Mostra quem está mais barato que os parecidos. Precisa de pelo menos 3 produtos com custo na categoria."}
          {base === "unica" && "A mesma margem para todos os produtos. Só para comparar aqui: não muda nada no Estoque."}
        </div>
      </div>
      {base === "item" && copiadas >= 5 && copiadas * 2 >= comMetaItem.length && (
        <div style={{ background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: 12, padding: "10px 12px", color: "#7c2d12", fontSize: 12.5, lineHeight: 1.55 }}>
          <strong>⚠️ Atenção:</strong> em {copiadas} de {comMetaItem.length} produtos a margem desejada é quase igual à margem que o preço de hoje já dá. Parece que ela foi preenchida a partir do preço atual. Por isso quase tudo aparece "na meta".
          <div style={{ marginTop: 6, display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button onClick={() => setBase("categoria")} style={{ ...chip(false), background: "#fff", border: "1px solid #fdba74", color: "#9a3412", fontWeight: 700 }}>Comparar com a categoria</button>
            <button onClick={() => setBase("unica")} style={{ ...chip(false), background: "#fff", border: "1px solid #fdba74", color: "#9a3412", fontWeight: 700 }}>Usar uma meta para todos</button>
          </div>
        </div>
      )}
      <div style={{ fontSize: 11.5, color: "#888", lineHeight: 1.5 }}>Custo e margem desejada vêm do Formador de Preço de cada item (Estoque → item). Para mudar, é lá; aqui é só para ver tudo junto.</div>
      {/* Pergunta da equipe (23/10/2026): "como chega nessas recomendações?" */}
      <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: 12, padding: "10px 12px", color: "#1e3a8a", fontSize: 12.5, lineHeight: 1.6 }}>
        <button onClick={() => setVerComo(v => !v)} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontWeight: 700, fontSize: 13, color: "#1e3a8a", width: "100%", textAlign: "left" }}>ℹ️ Como é calculado {verComo ? "▴" : "▾"}</button>
        {verComo && (
          <div style={{ marginTop: 6 }}>
            <div><strong>Custo por venda</strong> = custo da unidade × consumo por venda (do Formador de Preço do item).</div>
            <div style={{ marginTop: 4 }}><strong>Margem real</strong> = (preço − custo) ÷ preço. Ex.: custo R$ 9,50 e preço R$ 15,00 → 5,50 ÷ 15,00 = <strong>36,7%</strong>.</div>
            <div style={{ marginTop: 4 }}><strong>Markup real</strong> = (preço − custo) ÷ custo, o "quanto em cima do custo". Mesmo exemplo: 5,50 ÷ 9,50 = <strong>57,9%</strong>.</div>
            <div style={{ marginTop: 4 }}>Conversão: markup 50% = margem 33,3% · markup 100% (o dobro do custo) = margem 50% · markup 150% = margem 60% · markup 200% (o triplo) = margem 66,7%. No Formador de Preço dá para digitar a meta do jeito que preferir ("Meta em: Margem | Markup").</div>
            <div style={{ marginTop: 4 }}><strong>Meta usada</strong>: a que estiver escolhida em "Comparar a margem com" — a margem desejada de cada item, a margem típica da categoria (a do meio) ou uma meta única digitada aqui.</div>
            <div style={{ marginTop: 4 }}><strong>Preço sugerido</strong> = custo ÷ (1 − meta), arredondado <strong>para cima</strong> até o próximo R$ 0,50. Ex.: meta de 45% → 9,50 ÷ 0,55 = 17,27 → <strong>R$ 17,50</strong> (que dá 45,7%).</div>
            <div style={{ marginTop: 4 }}><strong>A mais por mês</strong> = (sugerido − preço de hoje) × quantos foram vendidos nos últimos 30 dias (salão + delivery). É uma estimativa: supõe que continue vendendo o mesmo tanto.</div>
            <div style={{ marginTop: 4 }}><strong>Situação:</strong> ✅ na meta (margem real igual ou acima da meta) · ⚠️ perto do limite (abaixo, mas a menos de 20% da meta: com meta de 45%, a partir de 36%) · 🚨 abaixo da meta (menos que isso) · 🚨 custo maior que o preço. "Podem subir" = perto do limite, abaixo da meta ou custo maior que o preço.</div>
            <div style={{ marginTop: 6, background: "#fff", borderRadius: 8, padding: "6px 9px", color: "#7c2d12" }}><strong>Atenção:</strong> a margem é sobre o <strong>preço</strong>, não "em cima do custo". Margem de 50% = vender pelo <strong>dobro</strong> do custo (custo R$ 6 → preço R$ 12). Pôr 50% em cima do custo (R$ 6 → R$ 9) dá só 33% de margem.</div>
            <div style={{ marginTop: 6 }}>A margem cobre só o custo do produto: gás, carvão, salários, aluguel e imposto também saem dela, então a meta precisa ser alta o bastante para isso.</div>
            <div style={{ marginTop: 4 }}>O sugerido é só referência: o sistema nunca muda preço sozinho, e com custo errado a sugestão também sai errada. Bebida de marca tem o preço do mercado como limite. Para aplicar um preço: Estoque → item → Formador de Preço → "Aplicar ao cardápio".</div>
          </div>
        )}
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {[["todos", "Todos"], ["subir", "💡 Podem subir"], ["ok", "✅ Na meta"], ["semcusto", "📦 Sem custo"]].map(([k, l]) => (
          <button key={k} onClick={() => setFiltro(k)} style={chip(filtro === k)}>{l}</button>
        ))}
      </div>
      {filtro === "subir" && ganhoTotal > 0 && (
        <div style={{ background: "#ecfdf5", border: "1px solid #a7f3d0", borderRadius: 12, padding: "10px 12px", color: "#065f46", fontSize: 12.5, lineHeight: 1.5 }}>
          Subindo para o sugerido os que estão abaixo da meta: cerca de <strong>+{fmtBR(ganhoTotal)} por mês</strong>, pelo que venderam nos últimos 30 dias. Em ordem de quem traz mais.
        </div>
      )}
      <div style={{ background: "#fff", borderRadius: 12, padding: "9px 14px", boxShadow: "0 2px 8px rgba(0,0,0,0.07)", display: "flex", alignItems: "center", gap: 8 }}>
        <span>🔍</span>
        <input value={busca} onChange={e => setBusca(e.target.value)} placeholder="Buscar produto..." style={{ border: "none", outline: "none", flex: 1, fontSize: 13, background: "transparent" }} />
        {busca && <span onClick={() => setBusca("")} style={{ cursor: "pointer", color: "#aaa", fontSize: 16 }}>×</span>}
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {categorias.map(c => <button key={c} onClick={() => setCat(c)} style={chip(cat === c)}>{c === "todos" ? "📋 Todas" : c}</button>)}
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button onClick={imprimir} style={{ flex: 1, minWidth: 150, background: "#7b1a0a", color: "#fff", border: "none", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>🖨️ Imprimir / salvar PDF</button>
        <button onClick={baixarCsv} style={{ flex: 1, minWidth: 150, background: "#fff", color: "#7b1a0a", border: "1.5px solid #7b1a0a", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>⬇️ Planilha</button>
      </div>
      {visiveis.length === 0 && <div style={{ textAlign: "center", padding: "24px 0", color: "#aaa", fontSize: 13 }}>Nenhum produto {filtro === "subir" ? "abaixo da meta" : filtro === "ok" ? "na meta" : filtro === "semcusto" ? "sem custo" : "encontrado"}{busca ? ` com "${busca}"` : ""}.</div>}
      {filtro === "subir"
        ? visiveis.length > 0 && <div style={card}>{ordenarSubir(visiveis).map(l => linhaProduto(l, true))}</div>
        : categorias.filter(c => c !== "todos").map(c => {
          const ls = visiveis.filter(l => l.item.categoria === c).sort((a, b) => String(a.item.nome).localeCompare(String(b.item.nome), "pt-BR", { sensitivity: "base" }));
          if (!ls.length) return null;
          return (
            <div key={c} style={card}>
              <div style={{ fontWeight: 800, fontSize: 14, color: "#7b1a0a", marginBottom: 6 }}>{c} <span style={{ fontWeight: 400, color: "#aaa", fontSize: 12 }}>· {ls.length}{base === "categoria" && tipicaDa(c) !== null ? ` · margem típica ${pct(tipicaDa(c))}` : ""}</span></div>
              {ls.map(l => linhaProduto(l))}
            </div>
          );
        })}
    </div>
  );
}

// ── RELATÓRIO ITEM POR ITEM ───────────────────────────────────
// Pedido da equipe (24/10/2026): o que saiu de cada item no dia, na semana,
// no mês ou no ano — vendido no salão e no delivery, consumo da equipe e
// perdas —, com busca de item que autocompleta e o dia a dia de cada um.
// O valor é o preço do item na comanda/pedido (antes do desconto da conta).
const DIAS_CURTO = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
function rotuloPedaco(agrupar, p) {
  if (agrupar === "hora") return p;
  if (agrupar === "mes") return MESES_NOME[Number(String(p).slice(5, 7)) - 1] || p;
  const d = diaDe(p);
  return `${DIAS_CURTO[d.getDay()]} ${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function RelatorioItens() {
  const [modo, setModo] = useState("dia");   // dia | semana | mes | ano | datas
  // O dia deste relatório vai das 06h às 06h (como o salão): à 01h, "hoje"
  // ainda é a noite que começou ontem
  const [ref, setRef] = useState(() => diaOperacional());
  const [datas, setDatas] = useState(() => [inicioDoMes(diaOperacional()), diaOperacional()]);
  const consulta = modo === "datas" ? `de=${datas[0]}&ate=${datas[1]}` : consultaPeriodo(modo, ref);
  const [rel, setRel] = useState(null);
  const [erro, setErro] = useState("");
  const [cardapio, setCardapio] = useState([]);
  const [sel, setSel] = useState(null);             // { chave, nome, unidade } escolhido na busca
  const [cat, setCat] = useState("todos");
  const [aberto, setAberto] = useState(null);       // item com o dia a dia aberto
  const [verPedacos, setVerPedacos] = useState(null); // null = automático

  async function carregar() {
    setErro("");
    try {
      const r = await authFetch(BACKEND_URL + "/relatorio/itens?" + consulta);
      if (r.ok) setRel(await r.json()); else setErro("Não foi possível carregar o relatório por item.");
    } catch { setErro("Sem conexão."); }
  }
  useEffect(() => { carregar(); }, [consulta]);
  useEffect(() => {
    authFetch(BACKEND_URL + "/cardapio").then(r => (r.ok ? r.json() : [])).then(c => setCardapio(Array.isArray(c) ? c : [])).catch(() => {});
  }, []);

  // A busca acha o que saiu no período e também o resto do cardápio (para
  // ver que um item não vendeu nada); o escolhido continua ao trocar o período.
  const opcoes = (() => {
    const m = new Map();
    for (const i of rel?.itens || []) m.set(i.chave, { _id: i.chave, nome: i.nome, unidade: i.unidade });
    for (const c of cardapio) {
      const nome = String(c?.nome || "").trim();
      if (c.ativo === false || !nome) continue;
      const k = nome.toLowerCase() + "|un";
      if (!m.has(k)) m.set(k, { _id: k, nome, unidade: "un" });
    }
    if (sel && !m.has(sel.chave)) m.set(sel.chave, { _id: sel.chave, nome: sel.nome, unidade: sel.unidade });
    return [...m.values()];
  })();
  const itens = rel?.itens || [];
  const escolhido = sel ? itens.find(i => i.chave === sel.chave) || null : null;
  const categorias = ordenarCategorias(itens.map(i => i.categoria));
  const catAtiva = categorias.includes(cat) ? cat : "todos"; // a categoria pode não ter nada no novo período
  const visiveis = sel ? (escolhido ? [escolhido] : []) : itens.filter(i => catAtiva === "todos" || i.categoria === catAtiva);
  const q = (v, un = "un") => (un === "un" ? qtdBR(v) : `${qtdBR(v)} ${un}`);
  const titulo = modo === "datas" ? rotuloDatas(datas[0], datas[1]) : rotuloPeriodo(modo, ref);
  const tituloPedacos = rel?.agrupar === "hora" ? "Hora a hora" : rel?.agrupar === "mes" ? "Mês a mês" : "Dia a dia";
  const pedacos = sel ? escolhido?.porPeriodo || [] : rel?.porPeriodo || [];
  const mostrarPedacos = verPedacos ?? pedacos.length <= 12;
  const base = sel
    ? escolhido || { vendido: 0, salao: 0, delivery: 0, vendidoValor: 0, cortesia: 0, equipe: 0, perdas: 0, emLanche: 0, aberto: 0, total: 0, unidade: sel.unidade }
    : { ...(rel?.totais || {}), unidade: "un" };

  const barras = (lista, un) => {
    const max = Math.max(1, ...lista.map(p => p.quantidade));
    return lista.map(p => (
      <div key={p.periodo} style={{ display: "flex", alignItems: "center", gap: 8, padding: "3px 0", fontSize: 12 }}>
        <div style={{ width: 64, color: "#555", flexShrink: 0 }}>{rotuloPedaco(rel.agrupar, p.periodo)}</div>
        <div style={{ flex: 1, minWidth: 30, background: "#f3f4f6", borderRadius: 4, height: 14, overflow: "hidden" }}>
          <div style={{ width: `${(p.quantidade / max) * 100}%`, background: "#c2410c", height: "100%", borderRadius: 4 }} />
        </div>
        <div style={{ width: 52, textAlign: "right", fontWeight: 700, color: "#333", flexShrink: 0 }}>{q(p.quantidade, un)}</div>
        {p.valor !== undefined && <div style={{ width: 78, textAlign: "right", color: "#888", flexShrink: 0 }}>{fmtBR(p.valor)}</div>}
      </div>
    ));
  };

  function imprimir() {
    if (!rel) return;
    const win = abrirJanelaImpressao("width=900,height=900");
    if (!win) return;
    const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const tr = (i) => `<tr><td>${esc(i.nome)}${i.unidade !== "un" ? ` <i>(${i.unidade})</i>` : ""}</td><td class="n">${qtdBR(i.salao)}</td><td class="n">${qtdBR(i.delivery)}</td><td class="n">${qtdBR(i.cortesia || 0)}</td><td class="n">${qtdBR(i.emLanche || 0)}</td><td class="n">${qtdBR(i.equipe)}</td><td class="n">${qtdBR(i.perdas)}</td><td class="n">${qtdBR(i.aberto || 0)}</td><td class="n"><b>${qtdBR(i.total)}</b></td><td class="n">${fmtBR(i.vendidoValor)}</td></tr>`;
    const corpo = ordenarCategorias(visiveis.map(i => i.categoria)).filter(c => c !== "todos")
      .map(c => `<tr class="c"><td colspan="10">${esc(c)}</td></tr>` + visiveis.filter(i => i.categoria === c).map(tr).join("")).join("");
    const pedTab = pedacos.length ? `<h2>${tituloPedacos}${sel ? " — " + esc(sel.nome) : ""}</h2><table><tr><th>${rel.agrupar === "hora" ? "Hora" : rel.agrupar === "mes" ? "Mês" : "Dia"}</th><th class="n">Quantidade</th>${sel ? "" : '<th class="n">Valor vendido</th>'}</tr>` +
      pedacos.map(p => `<tr><td>${rotuloPedaco(rel.agrupar, p.periodo)}</td><td class="n">${qtdBR(p.quantidade)}</td>${sel ? "" : `<td class="n">${fmtBR(p.valor)}</td>`}</tr>`).join("") + "</table>" : "";
    win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Itens ${esc(titulo)}</title>
      <style>body{font-family:Arial,sans-serif;padding:20px;color:#222;font-size:12px}h1{font-size:18px;margin:0 0 4px}h2{font-size:14px;margin:18px 0 0}table{width:100%;border-collapse:collapse;margin-top:10px}td,th{padding:5px 6px;border-bottom:1px solid #e5e5e5;text-align:left}td.n,th.n{text-align:right;white-space:nowrap}tr.c td{background:#f3f3f3;font-weight:bold;border-top:2px solid #999}@media print{button{display:none}}</style></head><body>
      <h1>Império dos Espetos — Item por item${sel ? ": " + esc(sel.nome) : ""}</h1><div style="color:#666">${esc(titulo)} (dia das 6h às 6h) · gerado em ${new Date().toLocaleString("pt-BR")} · valor = preço do item na comanda, antes do desconto da conta</div>
      <p>Vendidos: <b>${q(base.vendido, base.unidade)}</b> (salão ${qtdBR(base.salao)} · delivery ${qtdBR(base.delivery)}) · Valor vendido: <b>${fmtBR(base.vendidoValor)}</b> · Cortesia: <b>${qtdBR(base.cortesia || 0)}</b> · No lanche: <b>${qtdBR(base.emLanche || 0)}</b> · Equipe: <b>${qtdBR(base.equipe)}</b> · Perdas: <b>${qtdBR(base.perdas)}</b> · Mesa aberta: <b>${qtdBR(base.aberto || 0)}</b></p>
      ${visiveis.length ? `<table><tr><th>Item</th><th class="n">Salão</th><th class="n">Delivery</th><th class="n">Cortesia</th><th class="n">No lanche</th><th class="n">Equipe</th><th class="n">Perdas</th><th class="n">Mesa aberta</th><th class="n">Total</th><th class="n">Valor vendido</th></tr>${corpo}</table>` : "<p>Nada saiu nesse período.</p>"}
      <p style="color:#666">Cortesia = a casa deu, não foi cobrado. No lanche = espeto que foi dentro de um lanche (o lanche aparece na linha dele). Mesa aberta = já foi para a cozinha e a conta ainda não fechou. Total = tudo que saiu do estoque por causa do item.</p>
      ${pedTab}
      <br><button onclick="window.print()" style="padding:10px 18px;font-size:14px">🖨️ Imprimir / salvar PDF</button></body></html>`);
    win.document.close();
  }
  function baixarCsv() {
    const n = (v) => String(qtdNum(v)).replace(".", ",");
    const din = (v) => (Number(v) || 0).toFixed(2).replace(".", ",");
    const ls = [["Categoria", "Item", "Unidade", "Salão", "Valor salão", "Delivery", "Valor delivery", "Cortesia", "No lanche", "Equipe", "Perdas", "Mesa aberta", "Total que saiu", "Valor vendido"],
      ...visiveis.map(i => [i.categoria, i.nome, i.unidade, n(i.salao), din(i.salaoValor), n(i.delivery), din(i.deliveryValor), n(i.cortesia || 0), n(i.emLanche || 0), n(i.equipe), n(i.perdas), n(i.aberto || 0), n(i.total), din(i.vendidoValor)])];
    const csv = "﻿" + ls.map(l => l.map(x => `"${String(x).replace(/"/g, '""')}"`).join(";")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = `itens-${consulta.replace(/[=&]/g, "-")}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  const card = { background: "#fff", borderRadius: 14, padding: 14, boxShadow: "0 2px 10px rgba(0,0,0,0.07)" };
  const chip = (ativo) => ({ whiteSpace: "nowrap", padding: "6px 12px", borderRadius: 20, border: "none", cursor: "pointer", fontSize: 12, fontWeight: ativo ? 700 : 500, background: ativo ? "#7b1a0a" : "#f0f0f0", color: ativo ? "#fff" : "#555" });
  const linhaItem = (i) => {
    const ab = !sel && aberto === i.chave; // com item escolhido, o dia a dia já está no quadro de cima
    const partes = [i.salao && `Salão ${q(i.salao, i.unidade)}`, i.delivery && `Delivery ${q(i.delivery, i.unidade)}`, i.cortesia && `Cortesia ${q(i.cortesia, i.unidade)}`, i.emLanche && `No lanche ${q(i.emLanche, i.unidade)}`, i.equipe && `Equipe ${q(i.equipe, i.unidade)}`, i.perdas && `Perdas ${q(i.perdas, i.unidade)}`, i.aberto && `Mesa aberta ${q(i.aberto, i.unidade)}`].filter(Boolean);
    return (
      <div key={i.chave} style={{ borderTop: "1px solid #f3f3f3" }}>
        <div onClick={() => !sel && setAberto(ab ? null : i.chave)} style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "9px 0", cursor: sel ? "default" : "pointer" }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontWeight: 700, fontSize: 13.5, color: "#222" }}>{i.nome}{i.unidade !== "un" && <span style={{ fontWeight: 400, color: "#888", fontSize: 11.5 }}> ({i.unidade}, estoque)</span>}</div>
            <div style={{ fontSize: 12, color: "#555", marginTop: 1 }}>{partes.join(" · ")}</div>
            {i.vendidoValor > 0 && <div style={{ fontSize: 12, color: "#065f46", fontWeight: 700, marginTop: 1 }}>Vendido {fmtBR(i.vendidoValor)}</div>}
          </div>
          <div style={{ textAlign: "right", flexShrink: 0 }}>
            <div style={{ fontWeight: 800, fontSize: 17, color: "#7b1a0a" }}>{q(i.total, i.unidade)}</div>
            <div style={{ fontSize: 11, color: "#888" }}>no total{sel ? "" : ab ? " ▴" : " ▾"}</div>
          </div>
        </div>
        {ab && (
          <div style={{ background: "#fafafa", borderRadius: 8, padding: "8px 10px", marginBottom: 8 }}>
            {(i.salaoValor > 0 || i.deliveryValor > 0) && <div style={{ fontSize: 12, color: "#555", marginBottom: 6 }}>Salão {fmtBR(i.salaoValor)} · Delivery {fmtBR(i.deliveryValor)}</div>}
            <div style={{ fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>{tituloPedacos} (tudo que saiu)</div>
            {barras(i.porPeriodo, i.unidade)}
          </div>
        )}
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", gap: 6, background: "#fff", borderRadius: 12, padding: 5, boxShadow: "0 2px 8px rgba(0,0,0,0.07)" }}>
        {[["dia", "Dia"], ["semana", "Semana"], ["mes", "Mês"], ["ano", "Ano"], ["datas", "Datas"]].map(([k, l]) => (
          <button key={k} onClick={() => { setModo(k); setVerPedacos(null); }} style={{ flex: 1, padding: "8px 0", borderRadius: 8, border: "none", background: modo === k ? "#7b1a0a" : "transparent", color: modo === k ? "#fff" : "#888", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>{l}</button>
        ))}
      </div>
      {modo === "datas"
        ? <>
            <SeletorDatas de={datas[0]} ate={datas[1]} onMudar={(a, b) => { setDatas([a, b]); setVerPedacos(null); }} />
            <div style={{ fontWeight: 800, fontSize: 15, color: "#333", textAlign: "center" }}>{titulo}</div>
          </>
        : <NavPeriodo modo={modo} ref_={ref} setRef={(d) => { setRef(d); setVerPedacos(null); }} />}

      {/* Barra de busca com autocompletar (pedido de 24/10/2026) */}
      <div style={{ background: "#fff", borderRadius: 12, padding: "9px 12px", boxShadow: "0 2px 8px rgba(0,0,0,0.07)", display: "flex", alignItems: "flex-start", gap: 8 }}>
        <span style={{ paddingTop: 7 }}>🔍</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <BuscaItem itens={opcoes} valor={sel?.chave || ""} placeholder="Buscar item (ex.: alcatra, chopp)..."
            descrever={(o) => (o.unidade !== "un" ? `${o.nome} (${o.unidade}, estoque)` : o.nome)}
            onEscolher={(k) => { const o = opcoes.find(x => x._id === k); if (o) { setSel({ chave: o._id, nome: o.nome, unidade: o.unidade }); setAberto(null); setVerPedacos(null); } }} />
        </div>
        {sel && <button onClick={() => { setSel(null); setVerPedacos(null); }} style={{ background: "#f0f0f0", border: "none", borderRadius: 8, padding: "8px 10px", fontSize: 12, fontWeight: 700, color: "#555", cursor: "pointer", flexShrink: 0 }}>✕ Todos</button>}
      </div>

      {erro && <div style={{ background: "#fee2e2", color: "#991b1b", borderRadius: 10, padding: "10px 12px", fontSize: 13 }}>{erro} <button onClick={carregar} style={{ marginLeft: 8 }}>Tentar de novo</button></div>}
      {!rel && !erro && <div style={{ color: "#888", fontSize: 13, textAlign: "center" }}>Carregando...</div>}
      {rel && <>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Metrica icon="🍢" label={sel ? "Vendidos" : "Itens vendidos"} valor={q(base.vendido, base.unidade)} sub={`${qtdBR(base.salao)} salão · ${qtdBR(base.delivery)} delivery`} cor="#7b1a0a" />
          <Metrica icon="💰" label="Valor vendido" valor={fmtBR(base.vendidoValor)} sub="preço da comanda" cor="#10b981" />
          {base.cortesia > 0 && <Metrica icon="🎁" label="Cortesia" valor={q(base.cortesia, base.unidade)} sub="a casa deu, não foi cobrado" cor="#a21caf" />}
          <Metrica icon="👥" label="Equipe" valor={q(base.equipe, base.unidade)} cor="#0891b2" />
          <Metrica icon="🗑️" label="Perdas" valor={q(base.perdas, base.unidade)} cor="#f59e0b" />
          {base.emLanche > 0 && <Metrica icon="🥪" label="No lanche" valor={q(base.emLanche, base.unidade)} sub="espeto dentro do lanche" cor="#a16207" />}
          {base.aberto > 0 && <Metrica icon="🍽️" label="Mesa aberta" valor={q(base.aberto, base.unidade)} sub="na cozinha, conta não fechou" cor="#6d28d9" />}
          {sel && escolhido && <Metrica icon="📦" label="Saiu do estoque" valor={q(base.total, base.unidade)} sub="o total do item" cor="#334155" />}
        </div>
        <div style={{ fontSize: 11.5, color: "#888", lineHeight: 1.5 }}>
          Vendido = salão + delivery, pelo preço do item na comanda (antes do desconto da conta, sem a taxa de entrega).
          {" "}O dia vai das 6h às 6h: o que sai depois da meia-noite conta na noite anterior.
          {" "}O total de cada item é tudo que saiu do estoque por causa dele e bate com a movimentação do estoque:
          {" "}vendido + cortesia (a casa deu, não foi cobrado) + no lanche (o espeto que foi dentro de um lanche; o lanche aparece na linha dele) + equipe + perdas
          {" "}+ mesa aberta (já foi para a cozinha e a conta ainda não fechou; some daqui quando a mesa fecha e passa a contar como vendido).
          {" "}A venda conta na hora em que a conta fechou (delivery: na entrega).
          {!sel && " Perda de item controlado em kg ou litro aparece na unidade do estoque e fica fora da soma de unidades."}
        </div>

        {pedacos.length > 0 && (
          <div style={card}>
            <button onClick={() => setVerPedacos(!mostrarPedacos)} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontWeight: 800, fontSize: 14, color: "#7b1a0a", width: "100%", textAlign: "left" }}>
              📊 {tituloPedacos}{sel ? `: ${sel.nome}` : ""} {mostrarPedacos ? "▴" : "▾"}
            </button>
            <div style={{ fontSize: 11, color: "#888", marginTop: 2 }}>{sel ? "tudo que saiu do estoque (inclui no lanche e mesa aberta)" : "unidades vendidas, da equipe e perdas, e valor vendido"}</div>
            {mostrarPedacos && <div style={{ marginTop: 8 }}>{barras(pedacos, sel ? sel.unidade : "un")}</div>}
          </div>
        )}

        {!sel && categorias.length > 2 && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {categorias.map(c => <button key={c} onClick={() => setCat(c)} style={chip(catAtiva === c)}>{c === "todos" ? "📋 Todas" : c}</button>)}
          </div>
        )}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button onClick={imprimir} style={{ flex: 1, minWidth: 150, background: "#7b1a0a", color: "#fff", border: "none", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>🖨️ Imprimir / salvar PDF</button>
          <button onClick={baixarCsv} style={{ flex: 1, minWidth: 150, background: "#fff", color: "#7b1a0a", border: "1.5px solid #7b1a0a", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>⬇️ Planilha</button>
        </div>

        {visiveis.length === 0 && <div style={{ textAlign: "center", padding: "24px 0", color: "#aaa", fontSize: 13 }}>{sel ? `Nada de ${sel.nome} saiu em ${titulo.replace(/^Hoje, /, "hoje, ")}.` : "Nada saiu nesse período."}</div>}
        {ordenarCategorias(visiveis.map(i => i.categoria)).filter(c => c !== "todos").map(c => {
          const ls = visiveis.filter(i => i.categoria === c);
          return (
            <div key={c} style={card}>
              <div style={{ fontWeight: 800, fontSize: 14, color: "#7b1a0a", marginBottom: 6 }}>{c} <span style={{ fontWeight: 400, color: "#aaa", fontSize: 12 }}>· {ls.length}</span></div>
              {ls.map(linhaItem)}
            </div>
          );
        })}
      </>}
    </div>
  );
}

function RelatorioEquipe() {
  const [modo, setModo] = useState("mes");
  const [ref, setRef] = useState(hojeISO);
  const [rel, setRel] = useState(null);
  const [erro, setErro] = useState("");
  const [aberta, setAberta] = useState(null);            // pessoa com lançamentos abertos
  const [valores, setValores] = useState({});            // _id -> texto (correção à mão)
  const [obsEdit, setObsEdit] = useState({});            // _id -> observação sendo escrita
  // Baixa de pagamento (pedido da Daiane, 22/10/2026): { chave, ids, rotulo, forma }
  const [baixa, setBaixa] = useState(null);
  const [cfg, setCfg] = useState(null);
  const [verRegras, setVerRegras] = useState(false);
  const [novoDono, setNovoDono] = useState("");
  const [descTxt, setDescTxt] = useState("");

  async function carregar() {
    setErro("");
    try {
      const r = await authFetch(BACKEND_URL + "/consumo-interno?" + consultaPeriodo(modo, ref));
      if (r.ok) setRel(await r.json()); else setErro("Não foi possível carregar o relatório da equipe.");
    } catch { setErro("Sem conexão."); }
  }
  useEffect(() => { carregar(); }, [modo, ref]);
  useEffect(() => {
    authFetch(BACKEND_URL + "/config/equipe").then(r => (r.ok ? r.json() : null)).then(c => {
      if (c) { setCfg(c); setDescTxt(moedaDeNumero(c.descontoEspeto)); }
    }).catch(() => {});
  }, []);

  async function salvarRegras(nova) {
    try {
      const r = await authFetch(BACKEND_URL + "/config/equipe", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(nova) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { alert(d.erro || "Não foi possível salvar."); return; }
      setCfg(d); setDescTxt(moedaDeNumero(d.descontoEspeto)); setNovoDono("");
    } catch { alert("Sem conexão."); }
  }
  async function salvarValor(c, limpar = false) {
    const txt = valores[c._id];
    const valor = limpar ? null : (txt === undefined ? undefined : (txt.trim() === "" ? null : parseMoedaGlobal(txt)));
    if (valor === undefined) return;
    try {
      const r = await authFetch(BACKEND_URL + "/consumo-interno/" + c._id, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ valor }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { alert(d.erro || "Não foi possível salvar."); return; }
      setValores(v => { const n = { ...v }; delete n[c._id]; return n; });
      carregar();
    } catch { alert("Sem conexão."); }
  }
  // Auditoria: lançamento de dono gravado com custo errado ou faltando no dia
  async function atualizarPeloCustoDeHoje() {
    const alvos = rel.lista.filter(c => rel.divergentes.includes(String(c._id)));
    if (!alvos.length) return;
    const resumo = alvos.map(c => `${c.pessoa || "Sem nome"} (${new Date(c.data).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })}): ${fmtBR(c.custo)} → ${fmtBR(c.custoHoje)}`).join("\n");
    if (!window.confirm(`Atualizar ${alvos.length === 1 ? "1 lançamento" : alvos.length + " lançamentos"} de dono pelo custo cadastrado hoje no estoque?\n\n${resumo}\n\nO valor de antes fica guardado.`)) return;
    try {
      const r = await authFetch(BACKEND_URL + "/consumo-interno/recalcular", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: alvos.map(c => c._id) }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { alert(d.erro || "Não foi possível atualizar."); return; }
      carregar();
    } catch { alert("Sem conexão."); }
  }
  async function salvarObs(c) {
    const observacao = String(obsEdit[c._id] ?? "").trim();
    try {
      const r = await authFetch(BACKEND_URL + "/consumo-interno/" + c._id + "/observacao", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ observacao }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { alert(d.erro || "Não foi possível salvar a observação."); return; }
      setObsEdit(o => { const n = { ...o }; delete n[c._id]; return n; });
      carregar();
    } catch { alert("Sem conexão."); }
  }
  async function darBaixa() {
    if (!baixa?.forma) return;
    try {
      const r = await authFetch(BACKEND_URL + "/consumo-interno/baixa", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: baixa.ids, forma: baixa.forma }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { alert(d.erro || "Não foi possível dar baixa."); return; }
      setBaixa(null); carregar();
    } catch { alert("Sem conexão."); }
  }
  async function desfazerBaixa(c) {
    if (!window.confirm(`Desfazer a baixa do consumo de ${c.pessoa || "sem nome"} (${dataHora(c.data)}, ${fmtBR(c.valorEfetivo)})? Ele volta a ficar em aberto.`)) return;
    try {
      const r = await authFetch(BACKEND_URL + "/consumo-interno/baixa", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: [c._id], pago: false }) });
      if (r.ok) carregar(); else alert("Não foi possível desfazer a baixa.");
    } catch { alert("Sem conexão."); }
  }
  async function desfazer(c) {
    if (c.pagoEm) return alert("Esse consumo já está pago. Desfaça a baixa antes de desfazer o consumo.");
    if (!window.confirm(`Desfazer o consumo de ${c.pessoa || "sem nome"} (${c.itens.map(i => i.qty + "x " + i.nome).join(", ")})? Os itens voltam para o estoque.`)) return;
    try {
      const r = await authFetch(BACKEND_URL + "/consumo-interno/" + c._id, { method: "DELETE" });
      if (r.ok) carregar(); else alert("Não foi possível desfazer.");
    } catch { alert("Sem conexão."); }
  }

  const titulo = rotuloPeriodo(modo, ref);
  const regraTxt = (tipo) => tipo === "dono" ? "preço de custo" : `cardápio − ${fmtBR(cfg?.descontoEspeto ?? 2)} por espeto`;
  const lancamentosDe = (pp) => (rel?.lista || []).filter(c => (c.pessoa || "Sem nome").trim().toLowerCase() === pp.pessoa.toLowerCase());
  const dataHora = (d) => new Date(d).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const itensTxt = (c) => c.itens.map(i => `${i.qty}x ${i.nome}${i.nota ? ` (${i.nota})` : ""}`).join(", ");
  const FORMAS_TXT = { dinheiro: "Dinheiro (gaveta)", pix: "Pix", cartao: "Cartão", "desconto no salario": "Desconto no salário", outro: "Outro" };
  const pagoTxt = (c) => `pago em ${new Date(c.pagoEm).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })} · ${FORMAS_TXT[c.formaPagamento] || c.formaPagamento}`;
  const escolhaBaixa = () => (
    <div style={{ marginTop: 8, padding: 10, border: "1.5px solid #10b981", borderRadius: 10, background: "#f0fdf4" }}>
      <div style={{ fontSize: 12.5, fontWeight: 700, color: "#065f46", marginBottom: 6 }}>✅ Dar baixa: {baixa.rotulo}</div>
      <div style={{ fontSize: 11.5, color: "#555", marginBottom: 6 }}>Como foi pago? <span style={{ color: "#888" }}>Em dinheiro, o valor entra na conferência da gaveta do caixa aberto.</span></div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
        {Object.entries(FORMAS_TXT).map(([k, l]) => (
          <button key={k} onClick={() => setBaixa(b => ({ ...b, forma: k }))} style={{ padding: "7px 11px", borderRadius: 20, border: `2px solid ${baixa.forma === k ? "#10b981" : "#e0e0e0"}`, background: baixa.forma === k ? "#d1fae5" : "#fff", color: baixa.forma === k ? "#065f46" : "#555", fontWeight: baixa.forma === k ? 700 : 500, fontSize: 12.5, cursor: "pointer" }}>{l}</button>
        ))}
      </div>
      <div style={{ display: "flex", gap: 6 }}>
        <button onClick={darBaixa} disabled={!baixa.forma} style={{ flex: 1, background: baixa.forma ? "#065f46" : "#9ca3af", color: "#fff", border: "none", borderRadius: 8, padding: "9px 0", fontWeight: 700, fontSize: 13, cursor: baixa.forma ? "pointer" : "default" }}>Confirmar baixa</button>
        <button onClick={() => setBaixa(null)} style={{ background: "#f0f0f0", color: "#555", border: "none", borderRadius: 8, padding: "9px 14px", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
      </div>
    </div>
  );
  // Dias em que a pessoa consumiu, do mais antigo ao mais novo ("15/10, 17/10")
  const diasDe = (pp) => [...new Set(lancamentosDe(pp).slice().sort((a, b) => new Date(a.data) - new Date(b.data)).map(c => new Date(c.data).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })))];
  function imprimir() {
    if (!rel) return;
    const win = abrirJanelaImpressao("width=800,height=900");
    if (!win) return;
    // Cada pessoa com o total e, embaixo, cada consumo com a data (pedido da
    // dona, 21/10/2026: a data só aparecia abrindo o cartão ou na planilha)
    const linhas = rel.porPessoa.map(pp => `<tr class="p"><td><b>${pp.pessoa}</b><br><span style="color:#666;font-size:11px">${pp.tipo === "dono" ? "Dono · custo" : "Funcionário · " + regraTxt("funcionario")}</span></td><td>${pp.produtos.map(x => x.qtd + "x " + x.nome).join(", ")}</td><td class="n"><b>${fmtBR(pp.total)}</b><br><span style="font-size:11px;color:#555">em aberto ${fmtBR(pp.emAberto || 0)}<br>pago ${fmtBR(pp.pago || 0)}</span></td></tr>` +
      lancamentosDe(pp).map(c => `<tr class="l"><td>${dataHora(c.data)}</td><td>${itensTxt(c)}${c.observacao ? `<br><i>Obs.: ${c.observacao.replace(/</g, "&lt;")}</i>` : ""}</td><td class="n">${fmtBR(c.valorEfetivo)}<br><span style="font-size:11px">${c.pagoEm ? "✓ " + pagoTxt(c) : "em aberto"}</span></td></tr>`).join("")).join("");
    win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Equipe ${titulo}</title>
      <style>body{font-family:Arial,sans-serif;padding:24px;color:#222;font-size:13px}h1{font-size:20px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin-top:14px}td,th{padding:6px;border-bottom:1px solid #ddd;text-align:left;vertical-align:top}td.n,th.n{text-align:right;white-space:nowrap}tr.p td{border-top:2px solid #999;background:#f6f6f6}tr.l td{color:#555;font-size:12px;border-bottom:1px dotted #e5e5e5}tr.l td:first-child{padding-left:16px;white-space:nowrap}@media print{button{display:none}}</style></head><body>
      <h1>Império dos Espetos — Consumo da equipe</h1><div style="color:#666">${titulo} · fora do caixa · gerado em ${new Date().toLocaleString("pt-BR")}</div>
      <p>Donos (preço de custo): <b>${fmtBR(rel.donos.total)}</b> · Funcionários (a cobrar): <b>${fmtBR(rel.funcionarios.total)}</b><br>Em aberto: <b>${fmtBR(rel.emAberto || 0)}</b> · Pago: <b>${fmtBR(rel.pagoTotal || 0)}</b></p>
      <table><tr><th>Nome</th><th>Consumo</th><th class="n">Valor</th></tr>${linhas}</table>
      <br><button onclick="window.print()" style="padding:10px 18px;font-size:14px">🖨️ Imprimir / salvar PDF</button></body></html>`);
    win.document.close();
  }
  function baixarCsv() {
    if (!rel) return;
    const num = (v) => (Number(v) || 0).toFixed(2).replace(".", ",");
    const linhas = [["Consumo da equipe", titulo], [], ["Nome", "Tipo", "Itens", "Consumo", "Valor", "Em aberto", "Pago"],
      ...rel.porPessoa.map(pp => [pp.pessoa, pp.tipo === "dono" ? "Dono (custo)" : "Funcionário", pp.itens, pp.produtos.map(x => x.qtd + "x " + x.nome).join(", "), num(pp.total), num(pp.emAberto), num(pp.pago)]), [],
      ["Total donos (custo)", "", "", "", num(rel.donos.total)], ["Total funcionários (a cobrar)", "", "", "", num(rel.funcionarios.total)], [],
      ["LANÇAMENTOS", "Data", "Tipo", "Itens", "Valor", "Pagamento"],
      ...rel.lista.map(c => [c.pessoa || "Sem nome", new Date(c.data).toLocaleString("pt-BR"), c.tipo === "dono" ? "Dono" : "Funcionário", itensTxt(c) + (c.observacao ? ` | Obs.: ${c.observacao}` : ""), num(c.valorEfetivo), c.pagoEm ? pagoTxt(c) : "Em aberto"])];
    const csv = "\ufeff" + linhas.map(l => l.map(x => `"${String(x).replace(/"/g, '""')}"`).join(";")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" })); a.download = `equipe-${consultaPeriodo(modo, ref).split("=")[1]}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  const card = { background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)" };
  const selo = (tipo) => (
    <span style={{ fontSize: 10, fontWeight: 800, borderRadius: 6, padding: "2px 7px", marginLeft: 6, background: tipo === "dono" ? "#fef3c7" : "#ecfeff", color: tipo === "dono" ? "#92400e" : "#155e75", verticalAlign: "middle" }}>
      {tipo === "dono" ? "DONO · CUSTO" : "FUNCIONÁRIO"}
    </span>
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", gap: 6, background: "#fff", borderRadius: 12, padding: 5, boxShadow: "0 2px 8px rgba(0,0,0,0.07)" }}>
        {[["semana", "Semana"], ["mes", "Mês"], ["ano", "Ano"]].map(([k, l]) => (
          <button key={k} onClick={() => setModo(k)} style={{ flex: 1, padding: "8px 0", borderRadius: 8, border: "none", background: modo === k ? "#7b1a0a" : "transparent", color: modo === k ? "#fff" : "#888", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>{l}</button>
        ))}
      </div>
      <NavPeriodo modo={modo} ref_={ref} setRef={setRef} />
      {erro && <div style={{ background: "#fee2e2", color: "#991b1b", borderRadius: 10, padding: "10px 12px", fontSize: 13 }}>{erro}</div>}
      {!rel && !erro && <div style={{ color: "#888", fontSize: 13, textAlign: "center" }}>Carregando...</div>}
      {rel && (
        <>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <Metrica icon="👑" label="Donos (custo)" valor={fmtBR(rel.donos.total)} sub={`${rel.donos.pessoas} ${rel.donos.pessoas === 1 ? "pessoa" : "pessoas"}`} cor="#d97706" />
            <Metrica icon="👥" label="Funcionários (a cobrar)" valor={fmtBR(rel.funcionarios.total)} sub={`${rel.funcionarios.pessoas} ${rel.funcionarios.pessoas === 1 ? "pessoa" : "pessoas"}`} cor="#0891b2" />
            <Metrica icon="⏳" label="Em aberto" valor={fmtBR(rel.emAberto || 0)} sub={`pago ${fmtBR(rel.pagoTotal || 0)}`} cor="#065f46" />
            <Metrica icon="🍢" label="Itens" valor={rel.itensTotal} sub={`${rel.lancamentos} lançamento(s) · fora do caixa`} cor="#7b1a0a" />
          </div>
          {rel.divergentes?.length > 0 && (() => {
            const alvos = rel.lista.filter(c => rel.divergentes.includes(String(c._id)));
            const n = alvos.length;
            return (
              <div style={{ background: "#fee2e2", border: "1.5px solid #fca5a5", borderRadius: 10, padding: "10px 12px", fontSize: 12.5, color: "#991b1b", lineHeight: 1.5 }}>
                🔎 <strong>{n === 1 ? "1 lançamento de dono foi gravado" : `${n} lançamentos de dono foram gravados`}</strong> com um custo diferente do que está no estoque hoje (custo errado ou faltando no dia).
                Gravado: <strong>{fmtBR(alvos.reduce((s, c) => s + c.custo, 0))}</strong> · pelo custo de hoje: <strong>{fmtBR(alvos.reduce((s, c) => s + c.custoHoje, 0))}</strong>.
                <button onClick={atualizarPeloCustoDeHoje} style={{ display: "block", marginTop: 8, width: "100%", background: "#991b1b", color: "#fff", border: "none", borderRadius: 8, padding: "9px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>↻ Atualizar pelo custo de hoje</button>
              </div>
            );
          })()}
          {rel.itensSemCusto?.length > 0 && (
            <div style={{ background: "#fef3c7", border: "1.5px solid #fcd34d", borderRadius: 10, padding: "9px 12px", fontSize: 12.5, color: "#92400e", lineHeight: 1.5 }}>
              ⚠️ <strong>Sem custo cadastrado</strong> (contam R$ 0,00 para os donos): {rel.itensSemCusto.join(", ")}. Cadastre o custo em Estoque → item → Formador de Preço; depois use "Atualizar pelo custo de hoje".
            </div>
          )}
          {rel.lancamentos > 0 && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button onClick={imprimir} style={{ flex: 1, minWidth: 150, background: "#7b1a0a", color: "#fff", border: "none", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>🖨️ Imprimir / salvar PDF</button>
              <button onClick={baixarCsv} style={{ flex: 1, minWidth: 150, background: "#fff", color: "#7b1a0a", border: "1.5px solid #7b1a0a", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>⬇️ Planilha (por nome)</button>
            </div>
          )}
          {rel.lancamentos === 0 && <div style={{ textAlign: "center", padding: "24px 0", color: "#aaa", fontSize: 13 }}>Nenhum consumo da equipe {modo === "semana" ? "nesta semana" : modo === "ano" ? "neste ano" : "neste mês"}. Lance na mesa "Funcionários" do salão.</div>}
          {rel.porPessoa.map(pp => {
            const minhas = lancamentosDe(pp);
            const aberto = aberta === pp.pessoa;
            return (
              <div key={pp.pessoa} style={card}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
                  <div style={{ fontWeight: 800, fontSize: 15, color: "#333" }}>{pp.pessoa}{selo(pp.tipo)}</div>
                  <div style={{ fontWeight: 800, fontSize: 16, color: pp.tipo === "dono" ? "#b45309" : "#0e7490", whiteSpace: "nowrap" }}>{fmtBR(pp.total)}</div>
                </div>
                <div style={{ fontSize: 11.5, color: "#888", marginTop: 2 }}>{pp.itens} {pp.itens === 1 ? "item" : "itens"} em {pp.vezes} {pp.vezes === 1 ? "vez" : "vezes"} · {regraTxt(pp.tipo)}{pp.editados > 0 ? ` · ${pp.editados} com valor corrigido` : ""}{pp.tipo === "dono" && pp.semCusto > 0 ? " · ⚠️ itens sem custo" : ""}</div>
                <div style={{ fontSize: 12.5, color: "#555", marginTop: 6, lineHeight: 1.5 }}>{pp.produtos.map(x => `${x.qtd}x ${x.nome}`).join(", ")}</div>
                <div style={{ fontSize: 12, color: "#555", marginTop: 4 }}>📅 {diasDe(pp).length === 1 ? "Dia" : "Dias"}: <strong>{diasDe(pp).join(", ")}</strong></div>
                <div style={{ fontSize: 12, marginTop: 4, display: "flex", gap: 10, flexWrap: "wrap" }}>
                  <span style={{ color: pp.emAberto > 0 ? "#b45309" : "#888" }}>⏳ Em aberto: <strong>{fmtBR(pp.emAberto || 0)}</strong></span>
                  {pp.pago > 0 && <span style={{ color: "#065f46" }}>✅ Pago: <strong>{fmtBR(pp.pago)}</strong></span>}
                </div>
                {minhas.some(c => !c.pagoEm) && baixa?.chave !== pp.pessoa && (
                  <button onClick={() => { const ids = minhas.filter(c => !c.pagoEm).map(c => c._id); setBaixa({ chave: pp.pessoa, ids, forma: "", rotulo: `${pp.pessoa} — ${ids.length === 1 ? "1 lançamento" : ids.length + " lançamentos"} em aberto, ${fmtBR(pp.emAberto || 0)}` }); }}
                    style={{ marginTop: 8, width: "100%", background: "#fff", color: "#065f46", border: "1.5px solid #6ee7b7", borderRadius: 9, padding: "8px 0", fontWeight: 700, fontSize: 12.5, cursor: "pointer" }}>
                    ✅ Dar baixa em tudo em aberto ({fmtBR(pp.emAberto || 0)})
                  </button>
                )}
                {baixa?.chave === pp.pessoa && escolhaBaixa()}
                <button onClick={() => setAberta(aberto ? null : pp.pessoa)} style={{ marginTop: 6, background: "none", border: "none", color: "#7b1a0a", fontWeight: 700, fontSize: 12, cursor: "pointer", padding: 0 }}>{aberto ? "▴ Esconder lançamentos" : (minhas.length === 1 ? "▾ Ver o lançamento" : `▾ Ver os ${minhas.length} lançamentos`)}</button>
                {aberto && minhas.map(c => (
                  <div key={c._id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 0", borderTop: "1px solid #f3f3f3", fontSize: 12.5, flexWrap: "wrap" }}>
                    <div style={{ flex: "1 1 160px", minWidth: 0 }}>
                      <div style={{ color: "#555", fontSize: 11.5, fontWeight: 700 }}>📅 {dataHora(c.data)}</div>
                      <div style={{ color: "#444" }}>{itensTxt(c)}</div>
                      {obsEdit[c._id] !== undefined ? (
                        <div style={{ display: "flex", gap: 4, marginTop: 3 }}>
                          <input value={obsEdit[c._id]} autoFocus maxLength={300} placeholder="ex.: consumo de sábado 17/10"
                            onChange={e => setObsEdit(o => ({ ...o, [c._id]: e.target.value }))}
                            onKeyDown={e => { if (e.key === "Enter") salvarObs(c); if (e.key === "Escape") setObsEdit(o => { const n = { ...o }; delete n[c._id]; return n; }); }}
                            style={{ flex: 1, minWidth: 0, padding: "5px 8px", border: "1.5px solid #7b1a0a", borderRadius: 7, fontSize: 12 }} />
                          <button onClick={() => salvarObs(c)} style={{ background: "#7b1a0a", color: "#fff", border: "none", borderRadius: 7, padding: "5px 9px", cursor: "pointer", fontSize: 12, fontWeight: 700 }}>OK</button>
                          <button onClick={() => setObsEdit(o => { const n = { ...o }; delete n[c._id]; return n; })} title="Cancelar" style={{ background: "#f0f0f0", color: "#555", border: "none", borderRadius: 7, padding: "5px 8px", cursor: "pointer", fontSize: 12 }}>×</button>
                        </div>
                      ) : (
                        <div onClick={() => setObsEdit(o => ({ ...o, [c._id]: c.observacao || "" }))} title="Escrever ou corrigir a observação"
                          style={{ color: c.observacao ? "#7b1a0a" : "#aaa", fontSize: 11.5, cursor: "pointer", marginTop: 2 }}>
                          📝 {c.observacao || "adicionar observação"} <span style={{ color: "#bbb" }}>✏️</span>
                        </div>
                      )}
                      {c.pagoEm
                        ? <div style={{ fontSize: 11.5, color: "#065f46", fontWeight: 700, marginTop: 2 }}>✅ {pagoTxt(c)} <button onClick={() => desfazerBaixa(c)} style={{ background: "none", border: "none", color: "#888", fontSize: 11, cursor: "pointer", padding: 0, marginLeft: 4, textDecoration: "underline" }}>desfazer baixa</button></div>
                        : <div style={{ fontSize: 11.5, color: "#b45309", marginTop: 2 }}>⏳ Em aberto {baixa?.chave !== c._id && <button onClick={() => setBaixa({ chave: c._id, ids: [c._id], forma: "", rotulo: `${dataHora(c.data)}, ${fmtBR(c.valorEfetivo)}` })} style={{ background: "none", border: "none", color: "#065f46", fontSize: 11.5, fontWeight: 700, cursor: "pointer", padding: 0, marginLeft: 4, textDecoration: "underline" }}>dar baixa</button>}</div>}
                      {baixa?.chave === c._id && escolhaBaixa()}
                      {c.tipo === "funcionario" && c.valor !== null && <div style={{ color: "#888", fontSize: 11 }}>pela regra seria {fmtBR(c.valorRegra)}</div>}
                      {c.tipo === "dono" && c.custoHoje != null && Math.abs(c.custoHoje - c.custo) >= 0.01 && <div style={{ color: "#991b1b", fontSize: 11.5, fontWeight: 700 }}>gravado {fmtBR(c.custo)} · pelo custo de hoje {fmtBR(c.custoHoje)}</div>}
                      {c.tipo === "dono" && c.custoSuspeito > 0 && <div style={{ color: "#991b1b", fontSize: 11 }}>🚨 custo acima do preço do cardápio: confira o custo no Estoque</div>}
                      {c.tipo === "dono" && c.semCustoItens?.length > 0 && <div style={{ color: "#92400e", fontSize: 11 }}>sem custo: {c.semCustoItens.join(", ")}</div>}
                      {c.custoOriginal != null && <div style={{ color: "#888", fontSize: 11 }}>atualizado{c.recalculadoEm ? ` em ${new Date(c.recalculadoEm).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })}` : ""} (era {fmtBR(c.custoOriginal)})</div>}
                    </div>
                    {c.tipo === "dono" || c.pagoEm ? (
                      <span style={{ fontWeight: 700, color: c.tipo === "dono" ? "#b45309" : "#0e7490", whiteSpace: "nowrap" }}>{fmtBR(c.valorEfetivo)}{c.semCustoItens?.length > 0 && <span title="itens sem custo cadastrado"> ⚠️</span>}</span>
                    ) : (
                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <InputDinheiro value={valores[c._id] !== undefined ? valores[c._id] : moedaDeNumero(c.valorEfetivo)}
                          onChange={(t) => setValores(v => ({ ...v, [c._id]: t }))}
                          onKeyDown={(e) => { if (e.key === "Enter") salvarValor(c); }}
                          style={{ width: 100, padding: "6px 8px", border: `1.5px solid ${valores[c._id] !== undefined ? "#0891b2" : "#e0e0e0"}`, borderRadius: 8, fontSize: 13, textAlign: "right", fontWeight: 700, boxSizing: "border-box" }} />
                        {valores[c._id] !== undefined && <button onClick={() => salvarValor(c)} style={{ background: "#0891b2", color: "#fff", border: "none", borderRadius: 7, padding: "6px 9px", cursor: "pointer", fontSize: 12, fontWeight: 700 }}>OK</button>}
                        {c.valor !== null && valores[c._id] === undefined && <button onClick={() => salvarValor(c, true)} title="Voltar ao valor da regra" style={{ background: "#f0f0f0", color: "#555", border: "none", borderRadius: 7, padding: "6px 8px", cursor: "pointer", fontSize: 12 }}>↺ regra</button>}
                      </div>
                    )}
                    <button onClick={() => desfazer(c)} title={c.pagoEm ? "Pago: desfaça a baixa antes" : "Desfazer (devolve ao estoque)"} style={{ background: "#fee2e2", border: "none", borderRadius: 7, padding: "5px 8px", cursor: "pointer", fontSize: 13, opacity: c.pagoEm ? 0.35 : 1 }}>↩️</button>
                  </div>
                ))}
              </div>
            );
          })}
        </>
      )}

      {/* Regras: quem é dono e o desconto do funcionário */}
      <div style={card}>
        <button onClick={() => setVerRegras(v => !v)} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontWeight: 700, fontSize: 13, color: "#333", width: "100%", textAlign: "left" }}>
          ⚙️ Regras da equipe {verRegras ? "▴" : "▾"}
          {cfg && !verRegras && <span style={{ fontWeight: 400, color: "#888", fontSize: 12 }}> — donos: {cfg.donos.join(", ")} · desconto {fmtBR(cfg.descontoEspeto)} por espeto</span>}
        </button>
        {verRegras && cfg && (
          <div style={{ marginTop: 10, fontSize: 12.5, color: "#555", lineHeight: 1.5 }}>
            <div style={{ marginBottom: 6 }}><strong>Donos</strong> pagam o preço de custo. O nome da comanda na mesa "Funcionários" é comparado com esta lista (sem diferença de maiúscula e acento).</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
              {cfg.donos.map(n => (
                <span key={n} style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "#fef3c7", color: "#92400e", borderRadius: 16, padding: "4px 10px", fontWeight: 700 }}>
                  {n}<span onClick={() => { if (window.confirm(`Tirar ${n} da lista de donos?`)) salvarRegras({ donos: cfg.donos.filter(x => x !== n) }); }} style={{ cursor: "pointer", opacity: 0.7 }}>×</span>
                </span>
              ))}
            </div>
            <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
              <input value={novoDono} onChange={e => setNovoDono(e.target.value)} placeholder="Adicionar dono" maxLength={40} style={{ flex: 1, padding: "8px 10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 13 }} />
              <button onClick={() => novoDono.trim() && salvarRegras({ donos: [...cfg.donos, novoDono.trim()] })} style={{ background: "#7b1a0a", color: "#fff", border: "none", borderRadius: 8, padding: "8px 12px", fontWeight: 700, cursor: "pointer" }}>Adicionar</button>
            </div>
            <div style={{ marginBottom: 6 }}><strong>Funcionários</strong> pagam o preço do cardápio com desconto em cada espeto (bebida e o resto, preço cheio). O valor de cada lançamento pode ser corrigido à mão.</div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <span>Desconto por espeto:</span>
              <InputDinheiro value={descTxt} onChange={setDescTxt} style={{ width: 110, padding: "8px 10px", border: "1.5px solid #e0e0e0", borderRadius: 8, fontSize: 13, fontWeight: 700 }} />
              <button onClick={() => salvarRegras({ descontoEspeto: parseMoedaGlobal(descTxt) })} style={{ background: "#7b1a0a", color: "#fff", border: "none", borderRadius: 8, padding: "8px 12px", fontWeight: 700, cursor: "pointer" }}>Salvar</button>
            </div>
            <div style={{ fontSize: 11, color: "#888", marginTop: 8 }}>Mudar a regra vale para os próximos lançamentos; os já feitos guardam o valor calculado no dia.</div>
          </div>
        )}
      </div>
    </div>
  );
}

function RelatorioMensal({ mes, setMes }) {
  const [rel, setRel] = useState(null);
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState("");
  // Mês (dia a dia), ano inteiro (mês a mês) ou entre duas datas (dia a dia;
  // mês a mês se passar de 3 meses)
  const [modo, setModo] = useState("mes");   // mes | ano | datas
  const [datas, setDatas] = useState(() => [inicioDoMes(hojeISO()), hojeISO()]);
  const anual = modo === "ano", entreDatas = modo === "datas";
  const ano = String(mes).slice(0, 4);
  const titulo_ = entreDatas ? rotuloDatas(datas[0], datas[1]) : anual ? `Ano de ${ano}` : rotuloMes(mes);
  const consulta = entreDatas ? `de=${datas[0]}&ate=${datas[1]}` : anual ? "ano=" + ano : "mes=" + mes;
  useEffect(() => {
    let vivo = true;
    (async () => {
      setCarregando(true); setErro("");
      try {
        const r = await authFetch(BACKEND_URL + "/relatorio/mensal?" + consulta);
        if (!vivo) return;
        if (r.ok) setRel(await r.json()); else setErro("Não foi possível montar o relatório.");
      } catch { if (vivo) setErro("Sem conexão."); }
      if (vivo) setCarregando(false);
    })();
    return () => { vivo = false; };
  }, [consulta]);
  // Linhas do detalhe: dia a dia no mês, mês a mês no ano (com as perdas)
  // Consumo da equipe no mesmo período (fora do caixa), por pessoa
  const [equipe, setEquipe] = useState(null);
  async function carregarEquipe() {
    try {
      const r = await authFetch(BACKEND_URL + "/consumo-interno?" + consulta);
      setEquipe(r.ok ? await r.json() : null);
    } catch { setEquipe(null); }
  }
  useEffect(() => { carregarEquipe(); }, [consulta]);
  const porMes = !!rel?.porMes;
  const doPer = anual ? "do ano" : entreDatas ? "do período" : "do mês";
  const nestePer = anual ? "neste ano" : entreDatas ? "nesse período" : "neste mês";
  const periodos = rel ? (rel.porMes || rel.porDia || []).map(x => ({ chave: x.mes || x.dia, rotulo: x.mes ? (entreDatas ? rotuloMes(x.mes) : MESES_NOME[Number(x.mes.slice(5, 7)) - 1] || x.mes) : `${fmtDataBR(x.dia)} (${DIAS_CURTO[diaDe(x.dia).getDay()]})`, entradas: x.entradas, gastos: x.gastos, perdas: x.perdas || 0 })) : [];
  const perdasRel = rel?.perdas || { custo: 0, lancamentos: 0 };

  const card = { background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)" };
  const titulo = { fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 10 };
  const linha = (rotulo, valor, cor = "#333", peso = 500) => (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid #f3f3f3", fontSize: 13 }}>
      <span style={{ color: "#555" }}>{rotulo}</span><span style={{ fontWeight: peso, color: cor }}>{valor}</span>
    </div>
  );

  function imprimir() {
    if (!rel) return;
    const win = abrirJanelaImpressao("width=800,height=900");
    if (!win) return;
    const e = rel.entradas, g = rel.gastos;
    const tr = (c) => `<tr>${c.map((x, i) => `<td class="${i ? "n" : ""}">${x}</td>`).join("")}</tr>`;
    win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Relatório ${titulo_}</title>
      <style>body{font-family:Arial,sans-serif;padding:24px;color:#222;font-size:13px}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:22px 0 8px;border-bottom:2px solid #7b1a0a;padding-bottom:4px}
      table{width:100%;border-collapse:collapse}td,th{padding:5px 6px;border-bottom:1px solid #ddd;text-align:left}td.n,th.n{text-align:right;white-space:nowrap}.tot td{font-weight:bold;border-top:2px solid #333}
      .res{display:flex;gap:16px;margin:12px 0}.res div{flex:1;border:1px solid #ddd;border-radius:8px;padding:10px}.res b{display:block;font-size:18px}@media print{button{display:none}}</style></head><body>
      <h1>Império dos Espetos — ${titulo_}</h1><div style="color:#666">Entradas e gastos ${doPer} · gerado em ${new Date().toLocaleString("pt-BR")}</div>
      <div class="res"><div>Entradas<b>${fmtBR(e.total)}</b></div><div>Gastos<b>${fmtBR(g.total)}</b></div><div>Resultado<b style="color:${rel.resultado >= 0 ? "#047857" : "#b91c1c"}">${fmtBR(rel.resultado)}</b></div><div>Perdas<b style="color:#c2410c">${fmtBR(perdasRel.custo)}</b><span style="font-size:11px;color:#888">${perdasRel.lancamentos} lançamento(s), informativo</span></div></div>
      <h2>Entradas</h2><table>${tr(["Salão (" + e.qtdVendas + " comandas)", fmtBR(e.salao)])}${tr(["Delivery (" + e.qtdDelivery + " pedidos)", fmtBR(e.delivery)])}
      ${tr(["Pix", fmtBR(e.porForma.pix)])}${tr(["Cartão", fmtBR(e.porForma.cartao)])}${tr(["Dinheiro", fmtBR(e.porForma.dinheiro)])}${e.porForma.outros ? tr(["Outros / não informado", fmtBR(e.porForma.outros)]) : ""}
      <tr class="tot">${tr(["Total de entradas", fmtBR(e.total)]).slice(4)}</table>
      <div style="color:#666;margin-top:6px">Ticket médio: ${fmtBR(ticketMedio)} · Gorjetas recebidas (fora das entradas): ${fmtBR(e.gorjetas)} · Descontos dados: ${fmtBR(e.descontos)}</div>
      <h2>Gastos por tipo</h2><table>${g.porTipo.map(t => tr([t.tipo + " (" + t.qtd + ")", fmtBR(t.total)])).join("")}<tr class="tot">${tr(["Total de gastos", fmtBR(g.total)]).slice(4)}</table>
      <h2>${porMes ? "Mês a mês" : "Dia a dia"}</h2><table><tr><th>${porMes ? "Mês" : "Dia"}</th><th class="n">Entradas</th><th class="n">Gastos</th><th class="n">Saldo</th><th class="n">Perdas</th></tr>
      ${periodos.map(d => tr([d.rotulo, fmtBR(d.entradas), fmtBR(d.gastos), fmtBR(d.entradas - d.gastos), d.perdas ? fmtBR(d.perdas) : "—"])).join("")}</table>
      <h2>Todos os gastos</h2><table><tr><th>Data</th><th>Tipo</th><th>Descrição</th><th class="n">Valor</th></tr>
      ${g.lista.map(d => tr([fmtDataBR(diaBR(d.data)), d.tipo, d.descricao || "", fmtBR(d.valor)])).join("")}</table>
      <br><button onclick="window.print()" style="padding:10px 18px;font-size:14px">🖨️ Imprimir / salvar PDF</button></body></html>`);
    win.document.close();
  }
  function baixarCsv() {
    if (!rel) return;
    const e = rel.entradas, g = rel.gastos;
    const num = (v) => (Number(v) || 0).toFixed(2).replace(".", ",");
    const linhas = [["Relatório", titulo_], [],
      ["ENTRADAS"], ["Salão", num(e.salao)], ["Delivery", num(e.delivery)], ["Pix", num(e.porForma.pix)], ["Cartão", num(e.porForma.cartao)], ["Dinheiro", num(e.porForma.dinheiro)], ["Outros", num(e.porForma.outros)], ["Total entradas", num(e.total)], ["Vendas (comandas + pedidos)", e.qtdVendas + e.qtdDelivery], ["Ticket médio", num(ticketMedio)], ["Gorjetas (fora)", num(e.gorjetas)], ["Descontos", num(e.descontos)], [],
      ["GASTOS POR TIPO"], ...g.porTipo.map(t => [t.tipo, num(t.total)]), ["Total gastos", num(g.total)], [], ["RESULTADO", num(rel.resultado)], [],
      ["PERDAS (custo, informativo)", num(perdasRel.custo)], ["Lançamentos de perda", perdasRel.lancamentos], [],
      [porMes ? "MÊS A MÊS" : "DIA A DIA", "Entradas", "Gastos", "Saldo", "Perdas"], ...periodos.map(d => [d.rotulo, num(d.entradas), num(d.gastos), num(d.entradas - d.gastos), num(d.perdas)]), [],
      ["TODOS OS GASTOS", "Tipo", "Descrição", "Valor"], ...g.lista.map(d => [fmtDataBR(diaBR(d.data)), d.tipo, d.descricao || "", num(d.valor)])];
    const csv = "﻿" + linhas.map(l => l.map(c => `"${String(c).replace(/"/g, '""')}"`).join(";")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" })); a.download = `relatorio-${entreDatas ? datas[0] + "-a-" + datas[1] : anual ? ano : mes}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  const e = rel?.entradas, g = rel?.gastos;
  const nVendas = e ? e.qtdVendas + e.qtdDelivery : 0;
  const ticketMedio = nVendas ? e.total / nVendas : 0;
  const maxTipo = g?.porTipo?.[0]?.total || 1;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", gap: 6, background: "#fff", borderRadius: 12, padding: 5, boxShadow: "0 2px 8px rgba(0,0,0,0.07)" }}>
        {[["mes", "Mês"], ["ano", "Ano"], ["datas", "Entre datas"]].map(([v, l]) => (
          <button key={v} onClick={() => setModo(v)} style={{ flex: 1, padding: "8px 0", borderRadius: 8, border: "none", background: modo === v ? "#7b1a0a" : "transparent", color: modo === v ? "#fff" : "#888", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>{l}</button>
        ))}
      </div>
      {entreDatas
        ? <SeletorDatas de={datas[0]} ate={datas[1]} onMudar={(a, b) => setDatas([a, b])} />
        : anual
        ? <NavPeriodo modo="ano" ref_={mes + "-01"} setRef={(d) => setMes(String(d).slice(0, 4) + String(mes).slice(4, 7))} />
        : <NavMes mes={mes} setMes={setMes} />}
      {entreDatas && <div style={{ fontWeight: 800, fontSize: 15, color: "#333", textAlign: "center" }}>{titulo_}</div>}
      {erro && <div style={{ background: "#fee2e2", color: "#991b1b", borderRadius: 10, padding: "10px 12px", fontSize: 13 }}>{erro}</div>}
      {!rel && !erro && <div style={{ color: "#888", fontSize: 13, textAlign: "center" }}>Montando o relatório...</div>}
      {rel && (
        <>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", opacity: carregando ? 0.6 : 1 }}>
            <Metrica icon="📥" label="Entradas" valor={fmtBR(e.total)} sub={`${nVendas} ${nVendas === 1 ? "venda" : "vendas"}`} cor="#10b981" />
            <Metrica icon="🧾" label="Ticket médio" valor={fmtBR(ticketMedio)} sub="por comanda ou pedido" cor="#7b1a0a" />
            <Metrica icon="📤" label="Gastos" valor={fmtBR(g.total)} sub={`${g.qtd} lançamentos`} cor="#ef4444" />
            <Metrica icon={rel.resultado >= 0 ? "✅" : "⚠️"} label="Resultado" valor={fmtBR(rel.resultado)} sub={rel.resultado >= 0 ? "sobrou" : "faltou"} cor={rel.resultado >= 0 ? "#10b981" : "#ef4444"} />
            <Metrica icon="🗑️" label="Perdas" valor={fmtBR(perdasRel.custo)} sub={`${perdasRel.lancamentos} lançamento(s) · informativo`} cor="#f97316" />
            {equipe?.lancamentos > 0 && <Metrica icon="👥" label="Consumo da equipe" valor={fmtBR(equipe.donos.total + equipe.funcionarios.total)} sub={`donos ${fmtBR(equipe.donos.total)} · func. ${fmtBR(equipe.funcionarios.total)} · fora do caixa`} cor="#0891b2" />}
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button onClick={imprimir} style={{ flex: 1, minWidth: 150, background: "#7b1a0a", color: "#fff", border: "none", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>🖨️ Imprimir / salvar PDF</button>
            <button onClick={baixarCsv} style={{ flex: 1, minWidth: 150, background: "#fff", color: "#7b1a0a", border: "1.5px solid #7b1a0a", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>⬇️ Planilha para o contador</button>
          </div>

          <div style={card}>
            <div style={titulo}>📥 Entradas</div>
            {linha(`Salão (${e.qtdVendas} comandas)`, fmtBR(e.salao))}
            {linha(`Delivery (${e.qtdDelivery} pedidos)`, fmtBR(e.delivery))}
            <div style={{ fontSize: 11, color: "#888", margin: "10px 0 2px", fontWeight: 700, textTransform: "uppercase" }}>Por forma de pagamento</div>
            {linha("Pix", fmtBR(e.porForma.pix))}
            {linha("Cartão", fmtBR(e.porForma.cartao))}
            {linha("Dinheiro", fmtBR(e.porForma.dinheiro))}
            {e.porForma.outros > 0 && linha("Outros / não informado", fmtBR(e.porForma.outros))}
            {linha("Total de entradas", fmtBR(e.total), "#047857", 800)}
            <div style={{ fontSize: 11, color: "#888", marginTop: 8 }}>Gorjetas recebidas, fora das entradas: {fmtBR(e.gorjetas)} · Descontos dados: {fmtBR(e.descontos)}</div>
          </div>

          <div style={card}>
            <div style={titulo}>📤 Gastos por tipo</div>
            {g.porTipo.length === 0 && <div style={{ color: "#888", fontSize: 13 }}>Nenhum gasto lançado {nestePer}. Lance em "💸 Gastos".</div>}
            {g.porTipo.map(t => (
              <div key={t.tipo} style={{ marginBottom: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 3 }}>
                  <span style={{ color: "#333", fontWeight: 600 }}>{t.tipo} <span style={{ color: "#aaa", fontWeight: 400 }}>· {t.qtd}</span></span>
                  <span style={{ fontWeight: 700, color: "#b91c1c" }}>{fmtBR(t.total)}</span>
                </div>
                <div style={{ height: 6, background: "#f0f0f0", borderRadius: 3 }}><div style={{ height: "100%", width: (t.total / maxTipo) * 100 + "%", background: "linear-gradient(90deg,#ef4444,#b91c1c)", borderRadius: 3 }} /></div>
              </div>
            ))}
            {g.porTipo.length > 0 && linha("Total de gastos", fmtBR(g.total), "#b91c1c", 800)}
            {rel.perdas?.lancamentos > 0 && (
              <div style={{ fontSize: 11.5, color: "#c2410c", marginTop: 8 }}>
                🗑️ Perdas de mercadoria {anual ? "no ano" : entreDatas ? "no período" : "no mês"}: {rel.perdas.lancamentos} lançamento(s){rel.perdas.custo > 0 ? `, custo estimado ${fmtBR(rel.perdas.custo)}` : ""}. Já estão dentro das compras, por isso não entram no resultado; o detalhe está em Estoque → Perdas.
              </div>
            )}
          </div>

          {equipe?.lancamentos > 0 && (
            <div style={card}>
              <div style={{ ...titulo, display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                <span>👥 Consumo da equipe</span>
                <span style={{ fontSize: 11, color: "#888", fontWeight: 500 }}>fora do caixa</span>
              </div>
              {equipe.porPessoa.map(pp => (
                <div key={pp.pessoa} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "6px 0", borderBottom: "1px solid #f3f3f3", fontSize: 13 }}>
                  <span style={{ color: "#333", fontWeight: 700 }}>{pp.pessoa} <span style={{ color: "#aaa", fontWeight: 400 }}>· {pp.tipo === "dono" ? "dono, custo" : "funcionário"} · {pp.itens} {pp.itens === 1 ? "item" : "itens"}</span></span>
                  <span style={{ whiteSpace: "nowrap", fontWeight: 700, color: pp.tipo === "dono" ? "#b45309" : "#0e7490" }}>{fmtBR(pp.total)}</span>
                </div>
              ))}
              <div style={{ fontSize: 11, color: "#888", marginTop: 6 }}>Detalhes, correção de valores e regras em Relatórios → 👥 Equipe.</div>
            </div>
          )}

          <div style={card}>
            <div style={titulo}>📅 {porMes ? "Mês a mês" : "Dia a dia"}</div>
            {periodos.length === 0 && <div style={{ color: "#888", fontSize: 13 }}>Nada registrado {nestePer}.</div>}
            {periodos.length > 0 && (
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
                  <thead><tr style={{ color: "#888", fontSize: 11, textTransform: "uppercase" }}><th style={{ textAlign: "left", padding: "4px 6px" }}>{porMes ? "Mês" : "Dia"}</th><th style={{ textAlign: "right", padding: "4px 6px" }}>Entradas</th><th style={{ textAlign: "right", padding: "4px 6px" }}>Gastos</th><th style={{ textAlign: "right", padding: "4px 6px" }}>Saldo</th><th style={{ textAlign: "right", padding: "4px 6px" }}>Perdas</th></tr></thead>
                  <tbody>
                    {periodos.map(d => (
                      <tr key={d.chave} style={{ borderTop: "1px solid #f3f3f3" }}>
                        <td style={{ padding: "6px" }}>{d.rotulo}</td>
                        <td style={{ padding: "6px", textAlign: "right", color: "#047857" }}>{d.entradas ? fmtBR(d.entradas) : "—"}</td>
                        <td style={{ padding: "6px", textAlign: "right", color: "#b91c1c" }}>{d.gastos ? fmtBR(d.gastos) : "—"}</td>
                        <td style={{ padding: "6px", textAlign: "right", fontWeight: 700, color: d.entradas - d.gastos >= 0 ? "#333" : "#b91c1c" }}>{fmtBR(d.entradas - d.gastos)}</td>
                        <td style={{ padding: "6px", textAlign: "right", color: "#c2410c" }}>{d.perdas ? fmtBR(d.perdas) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Relatorios({ pedidos, taxaEntrega = TAXA_ENTREGA_PADRAO, faturadoSalao = 0, mesasSalao = [], setMesasSalaoRel, historicoSalao = [], setHistoricoSalao, setFaturadoSalaoRel }) {
  const [periodo, setPeriodo] = useState("semana");
  const [subAba, setSubAba] = useState("geral");
  const [mesRel, setMesRel] = useState(mesAtual);   // Gastos e relatório do mês andam juntos
  const [vendaAberta, setVendaAberta] = useState(null);
  const [corrigindo, setCorrigindo] = useState(null);   // _id da venda em correcao
  const [zerarAberto, setZerarAberto] = useState(false);
  const [relGarcons, setRelGarcons] = useState([]);
  const [loadingGarcons, setLoadingGarcons] = useState(false);
  const [relLucro, setRelLucro] = useState(null);
  const [loadingLucro, setLoadingLucro] = useState(false);
  // Início do período escolhido em cima ("Hoje", "7 dias", "30 dias"). O dia
  // começa às 06:00 (dia operacional), igual em todas as abas: antes Lucro e
  // Perdas contavam da meia-noite e Vendas/Garçons nem olhavam o período.
  const inicioDoPeriodo = (p) => {
    const d = inicioDoExpediente();
    d.setDate(d.getDate() - (({ hoje: 1, semana: 7, mes: 30 }[p] ?? 7) - 1));
    return d;
  };
  // Perdas de mercadoria no mesmo período do relatório
  const [perdasPeriodo, setPerdasPeriodo] = useState(null);
  useEffect(() => {
    let vivo = true;
    const de = inicioDoPeriodo(periodo);
    authFetch(`${BACKEND_URL}/estoque/perdas?de=${de.toISOString()}&ate=${new Date().toISOString()}`)
      .then(r => (r.ok ? r.json() : null)).then(d => { if (vivo) setPerdasPeriodo(d); }).catch(() => {});
    return () => { vivo = false; };
  }, [periodo]);
  // Emissao de NFC-e em lote: escolher varias comandas e mandar de uma vez
  const [modoLote, setModoLote] = useState(false);
  const [selecionadas, setSelecionadas] = useState([]);
  const [emitindoLote, setEmitindoLote] = useState(false);
  const [resultadoLote, setResultadoLote] = useState(null);

  function alternarSelecao(id) {
    setSelecionadas(atual => atual.includes(id) ? atual.filter(x => x !== id) : [...atual, id]);
  }
  function sairDoLote() {
    setModoLote(false); setSelecionadas([]); setResultadoLote(null);
  }

  async function emitirLote() {
    if (!selecionadas.length) return;
    const msg = [
      `Emitir ${selecionadas.length} nota(s) fiscal(is), somando ${fmtBR(totalSelecionado)}?`,
      "",
      "As notas vao para a SEFAZ como consumidor nao identificado.",
      "Se algum cliente pediu nota com CPF, emita essa pelo botao individual.",
    ].join("\n");
    if (!window.confirm(msg)) return;
    setEmitindoLote(true); setResultadoLote(null);
    try {
      const r = await authFetch(BACKEND_URL + "/notas/emitir-lote", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vendaIds: selecionadas }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setResultadoLote({ erroGeral: (d.erro || "Falha ao emitir") + (d.faltando?.length ? " Falta: " + d.faltando.join(", ") : "") });
      } else {
        setResultadoLote(d);
        const ok = new Set(d.resultados.filter(x => x.ok).map(x => x.vendaId));
        ok.forEach(id => atualizarVendaNaTela(id, { notaFiscalStatus: "autorizada" }));
        setSelecionadas(atual => atual.filter(id => !ok.has(String(id))));
      }
    } catch { setResultadoLote({ erroGeral: "Erro de conexao ao emitir o lote." }); }
    setEmitindoLote(false);
  }

  async function carregarRelGarcons() {
    setLoadingGarcons(true);
    try {
      // Sem as datas o servidor somava as vendas de sempre, qualquer que
      // fosse o período escolhido
      const de = inicioDoPeriodo(periodo);
      const res = await authFetch(`${BACKEND_URL}/garcons/relatorio?de=${de.toISOString()}&ate=${new Date().toISOString()}`);
      if (res.ok) setRelGarcons(await res.json());
    } catch {}
    setLoadingGarcons(false);
  }

  async function carregarLucro() {
    setLoadingLucro(true);
    try {
      const hoje = new Date();
      const de = inicioDoPeriodo(periodo);
      const res = await authFetch(`${BACKEND_URL}/relatorio/lucro?de=${de.toISOString()}&ate=${hoje.toISOString()}`);
      if (res.ok) setRelLucro(await res.json());
    } catch {}
    setLoadingLucro(false);
  }

  useEffect(() => {
    if (subAba === "garcons") carregarRelGarcons();
    if (subAba === "lucro") carregarLucro();
  }, [subAba, periodo]);

  // ── VENDAS DO SALÃO NO PERÍODO (Dashboard, Geral, Por dia, Ranking) ──
  // Antes essas telas usavam só as vendas do caixa aberto: depois do
  // fechamento do caixa ficavam zeradas, e "7 dias"/"30 dias" nunca contavam
  // as vendas dos dias anteriores. Agora vêm do servidor, pelo período.
  // O dia começa às 06:00 (dia operacional), como no resto do app.
  const diasPeriodo = { hoje: 1, semana: 7, mes: 30 }[periodo] ?? 7;
  const inicioPeriodo = inicioDoPeriodo(periodo);
  const chavePeriodo = inicioPeriodo.toISOString();
  const [vendasRel, setVendasRel] = useState({ chave: "", lista: null, erro: "" });
  useEffect(() => {
    let vivo = true;
    // Busca também o período anterior, para o comparativo do Dashboard
    const de = new Date(chavePeriodo); de.setDate(de.getDate() - diasPeriodo);
    const carregar = async () => {
      try {
        const r = await authFetch(`${BACKEND_URL}/vendas-salao/historico?de=${de.toISOString()}&ate=${new Date().toISOString()}`);
        const d = r.ok ? await r.json() : null;
        if (!vivo) return;
        if (Array.isArray(d)) setVendasRel({ chave: chavePeriodo, lista: d, erro: "" });
        else setVendasRel(v => ({ ...v, erro: "Não foi possível carregar as vendas do período." }));
      } catch { if (vivo) setVendasRel(v => ({ ...v, erro: "Sem conexão: as vendas do período não carregaram." })); }
    };
    carregar();
    const t = setInterval(carregar, 60000);
    return () => { vivo = false; clearInterval(t); };
    // historicoSalao.length: venda nova fechada aqui entra na hora
  }, [chavePeriodo, diasPeriodo, historicoSalao.length]);
  const carregandoVendas = vendasRel.lista === null || vendasRel.chave !== chavePeriodo;
  const vendasTodas = vendasRel.lista || [];   // período + o anterior
  const vendasPer = vendasTodas.filter(v => new Date(v.fechamento) >= inicioPeriodo);

  // Lista da aba Vendas: as vendas do período (servidor) e as recém-fechadas
  // neste aparelho que ainda não vieram na última leitura. Antes era só o
  // caixa aberto: com o caixa fechado a aba ficava vazia, qualquer período.
  const idsDoPeriodo = new Set(vendasPer.map(chaveVenda));
  const vendasLista = [
    ...vendasPer,
    ...historicoSalao.filter(v => !idsDoPeriodo.has(chaveVenda(v)) && new Date(v.fechamento) >= inicioPeriodo),
  ].sort((a, b) => new Date(b.fechamento) - new Date(a.fechamento));
  // Nota emitida, venda corrigida ou excluída: muda nas duas listas
  function atualizarVendaNaTela(id, patch) {
    const mesma = (x) => String(x._id) === String(id);
    setVendasRel(r => (r.lista ? { ...r, lista: r.lista.map(x => (mesma(x) ? { ...x, ...patch } : x)) } : r));
    if (setHistoricoSalao) setHistoricoSalao(h => h.map(x => (mesma(x) ? { ...x, ...patch } : x)));
  }
  function tirarVendaDaTela(v) {
    setVendasRel(r => (r.lista ? { ...r, lista: r.lista.filter(x => chaveVenda(x) !== chaveVenda(v)) } : r));
    // O faturamento do caixa só cai se a venda era do caixa aberto
    if (historicoSalao.some(x => chaveVenda(x) === chaveVenda(v)) && setFaturadoSalaoRel) {
      setFaturadoSalaoRel(f => Math.max(0, f - (Number(v.total) || 0)));
    }
    if (setHistoricoSalao) setHistoricoSalao(h => h.filter(x => chaveVenda(x) !== chaveVenda(v)));
  }
  // Só entra no lote venda do caixa aberto, já salva no servidor e sem nota.
  // O lote é para emitir as notas da noite de uma vez; venda de outro dia
  // tem o botão individual (não dá para mandar 7 dias de notas sem querer).
  const idsDoCaixa = new Set(historicoSalao.map(chaveVenda));
  const elegiveisLote = vendasLista.filter(v => v._id && v.notaFiscalStatus !== "autorizada" && Number(v.total) > 0 && idsDoCaixa.has(chaveVenda(v)));
  const idsDoLote = new Set(elegiveisLote.map(chaveVenda));
  const totalSelecionado = vendasLista
    .filter(v => selecionadas.includes(v._id))
    .reduce((soma, v) => soma + (Number(v.total) || 0), 0);
  // Cabeçalho do dia na lista: "Hoje", "Ontem" ou "qua 19/11" (dia operacional)
  const hojeOp = diaOperacional();
  const ontemOp = (() => { const d = inicioDoExpediente(); d.setDate(d.getDate() - 1); return diaOperacional(d); })();
  const rotuloDia = (dia) => {
    if (dia === hojeOp) return "Hoje";
    if (dia === ontemOp) return "Ontem";
    const d = new Date(dia + "T12:00:00");
    return d.toLocaleDateString("pt-BR", { weekday: "short", day: "2-digit", month: "2-digit" }).replace(".", "");
  };

  const entregues = pedidos.filter(p => p.status === "entregue");
  const pp = entregues.filter(p => new Date(p.horario) >= inicioPeriodo);
  const totalDelivery = pp.reduce((s, p) => s + totalPedido(p, taxaEntrega), 0);
  // Cupons no delivery + desconto dado no fechamento das comandas
  const descontoDelivery = pp.reduce((s, p) => s + (p.desconto || 0), 0);
  const descontoSalao = vendasPer.reduce((s, v) => s + (Number(v.desconto) || 0), 0);
  const totalDescontos = descontoDelivery + descontoSalao;
  const totalGorjetas = vendasPer.reduce((s, v) => s + (Number(v.gorjeta) || 0), 0);
  // Cortesia: o que a casa deu (não entra no faturamento)
  const totalCortesias = vendasPer.reduce((s, v) => s + (Number(v.cortesia) || 0), 0);
  const vendasComCortesia = vendasPer.filter(v => Number(v.cortesia) > 0).length;

  // Faturamento do salão — vendas fechadas no período + mesas abertas agora
  const totalSalaoAberto = mesasSalao.reduce((s, m) => s + totMesaVenda(m), 0);
  const totalSalaoFechado = vendasPer.reduce((s, v) => s + (Number(v.total) || 0), 0);
  const totalSalao = totalSalaoFechado + totalSalaoAberto;
  const totalGeral = totalDelivery + totalSalao;

  // Itens mais vendidos — delivery + salão
  const ci = {};
  pp.forEach(p => (p.itens || []).forEach(i => { ci[i.nome] = (ci[i.nome] || 0) + (i.qty || 1); }));
  vendasPer.forEach(v => (v.itens || []).forEach(i => { ci[i.nome] = (ci[i.nome] || 0) + (i.qty || 1); }));
  const mv = Object.entries(ci).sort((a, b) => b[1] - a[1])[0];
  const ri = Object.entries(ci).sort((a, b) => b[1] - a[1]).slice(0, 8);

  // Ranking por dia da semana — delivery + salão, no período
  const ds = ["Dom","Seg","Ter","Qua","Qui","Sex","Sáb"];
  // Dia da semana do expediente: a venda de 00:30 de sábado é da sexta
  const diaSemanaOp = (d) => new Date(diaOperacional(new Date(d)) + "T12:00:00").getDay();
  const porDia = ds.map((nome, idx) => {
    const pedidosDia = pp.filter(p => diaSemanaOp(p.horario) === idx);
    const vendasDia = vendasPer.filter(v => diaSemanaOp(v.fechamento) === idx);
    const fat = pedidosDia.reduce((s, p) => s + totalPedido(p, taxaEntrega), 0) + vendasDia.reduce((s, v) => s + (Number(v.total) || 0), 0);
    return { nome, fat, qtd: pedidosDia.length + vendasDia.length };
  });
  const maxDia = Math.max(...porDia.map(d => d.fat), 1);
  const melhorDia = [...porDia].sort((a,b) => b.fat - a.fat)[0];

  // Barras do gráfico temporal — delivery + salão
  const somaEntre = (ini, fim) =>
    pp.filter(p => { const t = new Date(p.horario); return t >= ini && t < fim; }).reduce((s, p) => s + totalPedido(p, taxaEntrega), 0) +
    vendasPer.filter(v => { const t = new Date(v.fechamento); return t >= ini && t < fim; }).reduce((s, v) => s + (Number(v.total) || 0), 0);
  let barras = [];
  if (periodo === "hoje") {
    // De 2 em 2 horas, das 16h à madrugada (a casa abre à tarde e fecha meia-noite)
    const agoraH = new Date();
    for (let h = 16; h <= 28; h += 2) {
      const ini = new Date(inicioPeriodo); ini.setHours(0, 0, 0, 0); ini.setHours(h);
      const fim = new Date(ini); fim.setHours(fim.getHours() + 2);
      if (h === 16) ini.setTime(inicioPeriodo.getTime());   // a 1ª barra pega o dia desde as 06:00
      barras.push({ label: h === 16 ? "até 18h" : (h % 24) + "h", valor: somaEntre(ini, fim), destaque: agoraH >= ini && agoraH < fim });
    }
  } else if (periodo === "semana") {
    for (let i = 6; i >= 0; i--) {
      const ini = new Date(inicioDoExpediente()); ini.setDate(ini.getDate() - i);
      const fim = new Date(ini); fim.setDate(fim.getDate() + 1);
      barras.push({ label: i === 0 ? "Hoje" : ds[ini.getDay()], valor: somaEntre(ini, fim), destaque: i === 0 });
    }
  } else {
    for (let s = 3; s >= 0; s--) {
      const fim = new Date(inicioDoExpediente()); fim.setDate(fim.getDate() + 1 - s * 7);
      const ini = new Date(fim); ini.setDate(ini.getDate() - 7);
      barras.push({ label: s === 0 ? "Esta sem." : "Sem. -" + s, valor: somaEntre(ini, fim), destaque: s === 0 });
    }
  }
  const maxB = Math.max(...barras.map(b => b.valor), 1);
  const avisoVendas = vendasRel.erro
    ? <div style={{ background: "#fee2e2", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#991b1b" }}>⚠️ {vendasRel.erro}</div>
    : carregandoVendas
      ? <div style={{ background: "#f5f5f5", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "#888" }}>⏳ Carregando as vendas do período...</div>
      : null;

  return (
    <div style={{ padding: "16px 14px", display: "flex", flexDirection: "column", gap: 14 }}>

      {/* Período (as telas do mês têm o próprio seletor) */}
      {!["gastos", "mes", "equipe", "precos", "itens"].includes(subAba) && (
        <div style={{ display: "flex", gap: 8, background: "#fff", borderRadius: 12, padding: 6, boxShadow: "0 2px 8px rgba(0,0,0,0.07)" }}>
          {[["hoje","Hoje"],["semana","7 dias"],["mes","30 dias"]].map(([k, l]) => (
            <button key={k} onClick={() => setPeriodo(k)} style={{ flex: 1, padding: "8px 0", borderRadius: 8, border: "none", background: periodo === k ? "#7b1a0a" : "transparent", color: periodo === k ? "#fff" : "#888", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>{l}</button>
          ))}
        </div>
      )}

      {/* Sub-abas */}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {[["dash","📈 Dashboard"],["geral","📊 Geral"],["gastos","💸 Gastos"],["mes","📆 Período"],["equipe","👥 Equipe"],["lucro","💰 Lucro"],["precos","🏷️ Preços"],["vendas","🧾 Vendas"],["diasemana","📅 Por dia"],["itens","🍢 Itens"],["ranking","🏆 Ranking"],["garcons","🧑‍🍳 Garçons"]].map(([k,l]) => (
          <button key={k} onClick={() => setSubAba(k)} style={{ flex:1, padding:"8px 4px", borderRadius:10, border:"none", background:subAba===k?"#7b1a0a":"#f0f0f0", color:subAba===k?"#fff":"#666", fontWeight:subAba===k?700:500, fontSize:12, cursor:"pointer", whiteSpace:"nowrap" }}>{l}</button>
        ))}
      </div>

      {/* DASHBOARD */}
      {["dash", "geral", "diasemana", "ranking", "vendas"].includes(subAba) && avisoVendas}
      {subAba === "dash" && (
        <DashboardCharts pedidos={pedidos} historicoSalao={vendasTodas} periodo={periodo} taxaEntrega={taxaEntrega} />
      )}

      {/* GASTOS DA LOJA e RELATÓRIO DO MÊS */}
      {subAba === "gastos" && <LancamentoGastos mes={mesRel} setMes={setMesRel} />}
      {subAba === "mes" && <RelatorioMensal mes={mesRel} setMes={setMesRel} />}
      {subAba === "equipe" && <RelatorioEquipe />}
      {subAba === "precos" && <RelatorioPrecos />}
      {subAba === "itens" && <RelatorioItens />}

      {/* GERAL */}
      {subAba === "geral" && <>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Metrica icon="💰" label="Total geral" valor={fmtBR(totalGeral)} cor="#7b1a0a" />
          <Metrica icon="🛵" label="Delivery" valor={fmtBR(totalDelivery)} sub={pp.length + " pedido" + (pp.length !== 1 ? "s" : "")} cor="#10b981" />
          <Metrica icon="🍽️" label="Salão" valor={fmtBR(totalSalao)} sub={`${vendasPer.length} venda${vendasPer.length !== 1 ? "s" : ""}${totalSalaoAberto > 0 ? " + " + fmtBR(totalSalaoAberto) + " em mesas abertas" : ""}`} cor="#3b82f6" />
          <Metrica icon="🏆" label="Mais vendido" valor={mv ? mv[1] + "x" : "—"} sub={mv ? mv[0] : ""} cor="#f59e0b" />
          {totalGorjetas > 0 && <Metrica icon="🙏" label="Gorjetas" valor={fmtBR(totalGorjetas)} sub="fora do faturamento" cor="#10b981" />}
          {totalCortesias > 0 && <Metrica icon="🎁" label="Cortesias" valor={fmtBR(totalCortesias)} sub={`${vendasComCortesia} comanda${vendasComCortesia !== 1 ? "s" : ""} · fora do faturamento`} cor="#a21caf" />}
          {totalDescontos > 0 && <Metrica icon="🎟️" label="Descontos" valor={fmtBR(totalDescontos)} sub={descontoSalao > 0 && descontoDelivery > 0 ? "cupons + comandas" : descontoSalao > 0 ? "no fechamento" : "via cupons"} cor="#8b5cf6" />}
          {perdasPeriodo?.lancamentos > 0 && <Metrica icon="🗑️" label="Perdas" valor={fmtBR(perdasPeriodo.custoTotal)} sub={`${perdasPeriodo.lancamentos} lançamento(s)${perdasPeriodo.porItem?.[0] ? " · mais: " + perdasPeriodo.porItem[0].nome : ""}`} cor="#f97316" />}
        </div>
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px 14px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 12 }}>📊 {periodo === "hoje" ? "Por hora" : periodo === "semana" ? "Por dia" : "Por semana"}</div>
          <div style={{ display: "flex", gap: 3, alignItems: "flex-end", height: 120 }}>
            {barras.map((b, i) => <Barra key={i} label={b.label} valor={b.valor} maximo={maxB} destaque={b.destaque} />)}
          </div>
        </div>
      </>}

      {/* VENDAS DO SALÃO */}
      {subAba === "vendas" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {/* Resumo */}
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <Metrica icon="🧾" label="Vendas" valor={vendasLista.length} sub={{ hoje: "hoje (desde as 06:00)", semana: "nos últimos 7 dias", mes: "nos últimos 30 dias" }[periodo]} cor="#7b1a0a" />
            <Metrica icon="💰" label="Total das vendas" valor={fmtBR(vendasLista.reduce((s, v) => s + (Number(v.total) || 0), 0))} sub="comandas fechadas" cor="#10b981" />
            <Metrica icon="🧑‍🍳" label="Garçons" valor={[...new Set(vendasLista.map(v=>v.garcom).filter(g=>g && g!=="—"))].length || "—"} cor="#3b82f6" />
          </div>

          {/* Botão zerar operação */}
          <div style={{ background: "#fff", borderRadius: 14, padding: "14px 16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 6 }}>🔄 Fechar turno</div>
            <div style={{ fontSize: 12, color: "#888", marginBottom: 10 }}>Todas as vendas já estão salvas no banco de dados. Ao fechar o turno, a tela é resetada para o próximo dia — sem perder nenhum dado.</div>
            {!zerarAberto ? (
              <button onClick={() => setZerarAberto(true)} style={{ background: "#fee2e2", color: "#ef4444", border: "1.5px solid #ef4444", borderRadius: 10, padding: "9px 20px", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
                🔄 Zerar operação
              </button>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ background: "#fef3c7", borderRadius: 8, padding: "8px 12px", fontSize: 12, color: "#92400e", fontWeight: 600 }}>
                  ⚠️ Esta ação não pode ser desfeita. Tem certeza?
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={async () => {
                    // Zera histórico de vendas
                    if (setHistoricoSalao) setHistoricoSalao([]);
                    // Zera faturamento acumulado
                    if (setFaturadoSalaoRel) setFaturadoSalaoRel(0);
                    // Libera todas as mesas
                    if (setMesasSalaoRel) setMesasSalaoRel(p => [...MESAS_ESPECIAIS_BASE, ...p.filter(m=>!m.tipo).map((_,i)=>initMesa(i))]);
                    // Zera tambem no servidor: sem isso o poll traz o salao
                    // inteiro de volta em 5 segundos.
                    try { await authFetch(BACKEND_URL + "/mesas", { method: "DELETE" }); } catch {}
                    // Limpa localStorage do salão
                    try {
                      localStorage.removeItem("imperio_faturado_salao");
                      localStorage.removeItem("imperio_mesas_salao");
                      localStorage.removeItem("imperio_historico_salao");
                      localStorage.removeItem("imperio_faturado_dia");
                      localStorage.removeItem("imperio_mesas_dia");
                      localStorage.removeItem("imperio_historico_dia");
                    } catch {}
                    setZerarAberto(false);
                  }} style={{ flex: 1, background: "#ef4444", color: "#fff", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 800, fontSize: 13, cursor: "pointer" }}>✅ Confirmar</button>
                  <button onClick={() => setZerarAberto(false)} style={{ flex: 1, background: "#f0f0f0", color: "#555", border: "none", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>Cancelar</button>
                </div>
              </div>
            )}
          </div>



          {/* Emissão de NFC-e em lote */}
          {elegiveisLote.length > 0 && (
            <div style={{ background: "#fff", borderRadius: 14, padding: "12px 14px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
              {!modoLote ? (
                <button onClick={() => setModoLote(true)}
                  style={{ width: "100%", background: "#fff", color: "#7b1a0a", border: "1.5px solid #7b1a0a", borderRadius: 10, padding: "10px 0", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
                  🧾 Emitir notas em lote do caixa aberto ({elegiveisLote.length} sem nota)
                </button>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>
                      {selecionadas.length} selecionada{selecionadas.length !== 1 ? "s" : ""}
                      {selecionadas.length > 0 && <span style={{ color: "#7b1a0a" }}> · {fmtBR(totalSelecionado)}</span>}
                    </div>
                    <button onClick={sairDoLote} style={{ background: "#f0f0f0", border: "none", borderRadius: 8, padding: "5px 12px", fontSize: 12, cursor: "pointer", color: "#555" }}>Sair</button>
                  </div>

                  <div style={{ display: "flex", gap: 6 }}>
                    <button onClick={() => setSelecionadas(elegiveisLote.map(v => v._id))}
                      style={{ flex: 1, background: "#f5f5f5", border: "none", borderRadius: 8, padding: "7px 0", fontSize: 12, cursor: "pointer", color: "#555", fontWeight: 600 }}>
                      Marcar todas ({elegiveisLote.length})
                    </button>
                    <button onClick={() => setSelecionadas([])}
                      style={{ flex: 1, background: "#f5f5f5", border: "none", borderRadius: 8, padding: "7px 0", fontSize: 12, cursor: "pointer", color: "#555", fontWeight: 600 }}>
                      Limpar
                    </button>
                  </div>

                  <button onClick={emitirLote} disabled={emitindoLote || !selecionadas.length}
                    style={{
                      background: (emitindoLote || !selecionadas.length) ? "#ccc" : "linear-gradient(135deg,#7b1a0a,#c0392b)",
                      color: "#fff", border: "none", borderRadius: 10, padding: "11px 0", fontWeight: 700, fontSize: 14,
                      cursor: (emitindoLote || !selecionadas.length) ? "not-allowed" : "pointer",
                    }}>
                    {emitindoLote ? "Emitindo... nao feche a tela" : `🧾 Emitir ${selecionadas.length} nota${selecionadas.length !== 1 ? "s" : ""}`}
                  </button>

                  <div style={{ fontSize: 11, color: "#888", lineHeight: 1.5 }}>
                    Vao como <strong>consumidor nao identificado</strong>. Se algum cliente pediu nota com CPF,
                    emita essa pelo botao dentro da comanda.
                  </div>

                  {resultadoLote?.erroGeral && (
                    <div style={{ background: "#fee2e2", color: "#991b1b", borderRadius: 8, padding: "9px 12px", fontSize: 12, fontWeight: 600, lineHeight: 1.5 }}>
                      {resultadoLote.erroGeral}
                    </div>
                  )}

                  {resultadoLote?.total !== undefined && (
                    <div style={{ background: "#faf9f8", borderRadius: 10, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
                      <div style={{ fontSize: 12, fontWeight: 700, color: "#333" }}>
                        {resultadoLote.autorizadas} autorizada{resultadoLote.autorizadas !== 1 ? "s" : ""}
                        {resultadoLote.falhas > 0 && <span style={{ color: "#991b1b" }}> · {resultadoLote.falhas} com erro</span>}
                      </div>
                      {resultadoLote.resultados.filter(x => !x.ok).map(x => {
                        const v = vendasLista.find(h => String(h._id) === String(x.vendaId));
                        return (
                          <div key={x.vendaId} style={{ fontSize: 11, color: "#991b1b", lineHeight: 1.45 }}>
                            <strong>{v ? `Mesa ${v.mesa}` : x.vendaId}</strong>: {x.erro}
                            {x.detalhes?.length ? " — " + x.detalhes.slice(0, 3).join("; ") : ""}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Lista de vendas */}
          {vendasLista.length === 0 ? (
            !carregandoVendas && (
              <div style={{ textAlign: "center", padding: "40px 20px", color: "#ccc" }}>
                <div style={{ fontSize: 40, marginBottom: 8 }}>🧾</div>
                <div>{periodo === "hoje" ? "Nenhuma venda hoje ainda" : "Nenhuma venda no período"}</div>
              </div>
            )
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {vendasLista.map((v, i) => {
                const dia = diaOperacional(new Date(v.fechamento));
                const diaAnterior = i > 0 ? diaOperacional(new Date(vendasLista[i - 1].fechamento)) : null;
                const doDia = dia !== diaAnterior ? vendasLista.filter(x => diaOperacional(new Date(x.fechamento)) === dia) : null;
                return (
                <Fragment key={chaveVenda(v)}>
                {doDia && (
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: i > 0 ? "8px 4px 0" : "0 4px", fontSize: 12, fontWeight: 700, color: "#7b1a0a" }}>
                    <span style={{ textTransform: "capitalize" }}>{rotuloDia(dia)}</span>
                    <span style={{ color: "#888", fontWeight: 600 }}>{doDia.length} venda{doDia.length !== 1 ? "s" : ""} · {fmtBR(doDia.reduce((s, x) => s + (Number(x.total) || 0), 0))}</span>
                  </div>
                )}
                <div style={{ background: "#fff", borderRadius: 14, padding: "14px 16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", border: vendaAberta === chaveVenda(v) ? "2px solid #7b1a0a" : "2px solid transparent" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer" }}
                    onClick={() => {
                      // No modo lote, tocar na comanda marca/desmarca em vez de abrir
                      if (modoLote && idsDoLote.has(chaveVenda(v))) return alternarSelecao(v._id);
                      setVendaAberta(vendaAberta === chaveVenda(v) ? null : chaveVenda(v));
                    }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      {modoLote && idsDoLote.has(chaveVenda(v)) && (
                        <input type="checkbox" readOnly
                          checked={selecionadas.includes(v._id)}
                          style={{ width: 20, height: 20, accentColor: "#7b1a0a", flexShrink: 0, cursor: "pointer" }} />
                      )}
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 14 }}>
                        Mesa {v.mesa} {v.cliente && v.cliente !== "—" ? `— ${v.cliente}` : ""}
                        {v.parcial && <span style={{ marginLeft: 6, background: "#ecfeff", color: "#0e7490", borderRadius: 8, padding: "1px 7px", fontSize: 10, fontWeight: 700 }}>parcial</span>}
                      </div>
                      <div style={{ fontSize: 12, color: "#888", marginTop: 2 }}>
                        👤 {v.garcom} · {new Date(v.fechamento).toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"})}
                        {v.abertura && ` · ⏱️ ${Math.round((new Date(v.fechamento)-new Date(v.abertura))/60000)}min`}
                      </div>
                    </div>
                    </div>
                    <div style={{ textAlign: "right" }}>
                      <div style={{ fontWeight: 800, fontSize: 16, color: "#7b1a0a" }}>{fmtBR(v.total)}</div>
                      <div style={{ fontSize: 11, color: "#888" }}>{v.pagamento === "pix" ? "🟢 Pix" : v.pagamento === "cartao" ? "💳 " + nomeDoPagamento(v.pagamentos?.[0] || { tipo: "cartao" }) : v.pagamento === "misto" ? "🔀 Misto" : v.pagamento === "cortesia" ? "🎁 Cortesia" : "💵 Dinheiro"}</div>
                      {Number(v.cortesia) > 0 && v.pagamento !== "cortesia" && <div style={{ fontSize: 10.5, color: "#a21caf", fontWeight: 700 }}>🎁 {fmtBR(Number(v.cortesia))} cortesia</div>}
                      {Number(v.gorjeta) > 0 && <div style={{ fontSize: 10.5, color: "#10b981", fontWeight: 700 }}>🙏 + {fmtBR(Number(v.gorjeta))} gorjeta</div>}
                      {Number(v.dinheiroDevolvido) > 0 && <div style={{ fontSize: 10.5, color: "#1d4ed8", fontWeight: 700 }}>💵 devolveu {fmtBR(Number(v.dinheiroDevolvido))} em dinheiro</div>}
                      <BadgeNota status={v.notaFiscalStatus} />
                    </div>
                  </div>
                  {vendaAberta === chaveVenda(v) && (
                    <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px dashed #f0f0f0" }}>
                      {v.itens.map((it,i) => (
                        <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "3px 0", color: "#555" }}>
                          <span>{it.qty}x {it.nome}{qtdCortesia(it) > 0 && <span style={{ color: "#a21caf", fontWeight: 700 }}> 🎁{rotuloCortesia(it).replace(/[()]/g, "")}</span>}</span>
                          <span>{fmtBR((it.qty*it.preco))}</span>
                        </div>
                      ))}
                      {v._id && Number(v.total) > 0 && <BotaoEmitirNota venda={v} onEmitido={(st, notaId) => atualizarVendaNaTela(v._id, { notaFiscalStatus: st || "autorizada", notaFiscalId: notaId || v.notaFiscalId })} />}
                      <div style={{ marginTop: 10, paddingTop: 10, borderTop: `1px solid ${T.grayL}`, display:"flex", gap:8 }}>
                        <button onClick={(e)=>{
                          e.stopPropagation();
                          const win = abrirJanelaImpressao('width=400,height=600');
                          if (!win) return;
                          win.document.write(`<!DOCTYPE html><html><head><title>Venda Mesa ${v.mesa}</title><style>
                            body{font-family:'Courier New',monospace;padding:20px;max-width:320px;margin:0 auto}
                            h2{text-align:center;font-size:16px;margin-bottom:4px}
                            .sub{text-align:center;font-size:12px;color:#666;margin-bottom:16px}
                            .linha{display:flex;justify-content:space-between;font-size:13px;padding:3px 0;border-bottom:1px dashed #eee}
                            .total{display:flex;justify-content:space-between;font-size:15px;font-weight:bold;padding:8px 0;border-top:2px solid #000;margin-top:8px}
                            .info{font-size:12px;color:#555;margin-bottom:10px}
                            .rodape{text-align:center;font-size:11px;color:#999;margin-top:16px}
                            @media print{button{display:none}}
                          </style></head><body>
                            <h2>👑 Império dos Espetos</h2>
                            <div class="sub">Relatório de Venda — Mesa ${v.mesa}</div>
                            <div class="info">${v.cliente&&v.cliente!=='—'?'Cliente: '+v.cliente+'<br>':''}${v.garcom&&v.garcom!=='—'?'Garçom: '+v.garcom+'<br>':''}Fechamento: ${new Date(v.fechamento).toLocaleString('pt-BR',{hour:'2-digit',minute:'2-digit',day:'2-digit',month:'2-digit'})}</div>
                            ${v.itens.map(it=>`<div class="linha"><span>${it.qty||1}x ${it.nome}${rotuloCortesia(it)}</span><span>${fmtBR(((it.qty||1)*it.preco))}</span></div>`).join('')}
                            ${v.desconto > 0 || v.cortesia > 0 ? `<div class="linha"><span>Subtotal</span><span>${fmtBR((v.subtotal||v.total))}</span></div>` : ''}
                            ${v.cortesia > 0 ? `<div class="linha"><span>Cortesia</span><span>− ${fmtBR(v.cortesia)}</span></div>` : ''}
                            ${v.desconto > 0 ? `<div class="linha"><span>Desconto${v.descontoInfo?' ('+v.descontoInfo+')':''}</span><span>− ${fmtBR(v.desconto)}</span></div>` : ''}
                            <div class="total"><span>TOTAL</span><span>${fmtBR(v.total)}</span></div>
                            ${Number(v.gorjeta) > 0 ? `<div class="linha"><span>Gorjeta${v.gorjetaInfo?' ('+v.gorjetaInfo+')':''}</span><span>+ ${fmtBR(Number(v.gorjeta))}</span></div>
                            <div class="total"><span>A PAGAR</span><span>${fmtBR((v.total + Number(v.gorjeta)))}</span></div>` : ''}
                            <div class="info" style="margin-top:10px">Pagamento: ${descrevePagamento(v.pagamentos, v.pagamento)}</div>
                            ${Number(v.dinheiroDevolvido) > 0 ? `<div class="total"><span>TROCO EM DINHEIRO</span><span>${fmtBR(Number(v.dinheiroDevolvido))}</span></div>` : ""}
                            <div class="rodape">Obrigado! 🍢</div>
                            <br><button onclick="window.print()">🖨️ Imprimir</button>
                          </body></html>`);
                          win.document.close();
                          setTimeout(()=>win.print(),500);
                        }} style={{ flex:1, background:T.grayLL, color:T.gray, border:`1px solid ${T.grayL}`, borderRadius:T.radiusS, padding:"8px 0", fontWeight:600, fontSize:12, cursor:"pointer" }}>
                          🖨️ Imprimir
                        </button>
                        <button onClick={async (e) => {
                          e.stopPropagation();
                          if (window.confirm(`Excluir venda da Mesa ${v.mesa} (${fmtBR(v.total)})?`)) {
                            // Remove do MongoDB se tiver _id. Se o servidor recusar (ex.: venda
                            // com nota autorizada), a venda fica na tela e o motivo aparece.
                            if (v._id) {
                              try {
                                const r = await authFetch(BACKEND_URL + "/vendas-salao/" + v._id, { method: "DELETE" });
                                if (!r.ok) { const d = await r.json().catch(() => ({})); alert("Nao foi possivel excluir: " + (d.erro || r.status)); return; }
                              } catch { alert("Sem conexao: a venda nao foi excluida."); return; }
                            }
                            tirarVendaDaTela(v);
                            setVendaAberta(null);
                          }
                        }} style={{ background: "#fee2e2", color: "#ef4444", border: "1.5px solid #ef4444", borderRadius: 10, padding: "8px 16px", fontWeight: 700, fontSize: 13, cursor: "pointer", flex: 1 }}>
                          🗑️ Excluir
                        </button>
                        {/* Comanda toda em cortesia não tem valor nem pagamento para corrigir */}
                        {v._id && v.pagamento !== "cortesia" && (
                          <button onClick={(e) => { e.stopPropagation(); setCorrigindo(c => c === v._id ? null : v._id); }}
                            style={{ background: "#eff6ff", color: "#1d4ed8", border: "1.5px solid #bfdbfe", borderRadius: 10, padding: "8px 16px", fontWeight: 700, fontSize: 13, cursor: "pointer", flex: 1 }}>
                            ✏️ Corrigir
                          </button>
                        )}
                      </div>

                      {corrigindo === v._id && (
                        <CorrigirVenda venda={v}
                          onCancelar={() => setCorrigindo(null)}
                          onPronto={(atualizada) => {
                            setCorrigindo(null);
                            if (atualizada) atualizarVendaNaTela(atualizada._id, atualizada);
                          }} />
                      )}

                      {(v.edicoes || []).length > 0 && (
                        <div style={{ marginTop: 8, background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 9, padding: "8px 11px", fontSize: 11, color: "#92400e", lineHeight: 1.6 }}>
                          ✏️ Corrigida {v.edicoes.length}x — última por <strong>{v.edicoes[v.edicoes.length-1].por || "?"}</strong>
                          {v.edicoes[v.edicoes.length-1].motivo ? `: "${v.edicoes[v.edicoes.length-1].motivo}"` : ""}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                </Fragment>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* POR DIA DA SEMANA */}
      {subAba === "diasemana" && <>
        <div style={{ background: "linear-gradient(135deg,#7b1a0a,#c0392b)", borderRadius: 14, padding: "14px 16px", color: "#fff" }}>
          <div style={{ fontSize: 12, opacity: 0.8 }}>Melhor dia da semana</div>
          <div style={{ fontWeight: 800, fontSize: 20, marginTop: 4 }}>📅 {melhorDia.nome}</div>
          <div style={{ fontSize: 13, opacity: 0.9, marginTop: 2 }}>{fmtBR(melhorDia.fat)} · {melhorDia.qtd} pedidos</div>
        </div>
        <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 14 }}>Faturamento por dia da semana</div>
          {porDia.map((d, i) => (
            <div key={i} style={{ marginBottom: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 5 }}>
                <span style={{ fontWeight: 600, color: "#333" }}>{d.nome}</span>
                <span style={{ color: "#888", fontSize: 12 }}>{d.qtd} pedido{d.qtd !== 1 ? "s" : ""} · <span style={{ fontWeight: 700, color: "#7b1a0a" }}>{fmtBR(d.fat)}</span></span>
              </div>
              <div style={{ height: 8, background: "#f0f0f0", borderRadius: 4 }}>
                <div style={{ height: "100%", width: ((d.fat / maxDia) * 100) + "%", background: d.fat === melhorDia.fat ? "linear-gradient(90deg,#f59e0b,#d97706)" : "linear-gradient(90deg,#c0392b,#7b1a0a)", borderRadius: 4, transition: "width 0.6s", minWidth: d.fat > 0 ? 4 : 0 }} />
              </div>
            </div>
          ))}
        </div>
      </>}

      {/* RANKING ITENS */}
      {subAba === "ranking" && <>
        {ri.length === 0
          ? <div style={{ textAlign: "center", padding: "40px 0", color: "#ccc" }}>Nenhum dado no período</div>
          : <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 14 }}>🏆 Itens mais pedidos</div>
              {ri.map(([nome, qty], i) => (
                <div key={nome} style={{ marginBottom: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 4 }}>
                    <span style={{ color: "#333", fontWeight: i < 3 ? 700 : 400 }}>{["🥇","🥈","🥉","4️⃣","5️⃣","6️⃣","7️⃣","8️⃣"][i]} {nome}</span>
                    <span style={{ fontWeight: 700, color: "#7b1a0a" }}>{qty}x</span>
                  </div>
                  <div style={{ height: 6, background: "#f0f0f0", borderRadius: 3 }}>
                    <div style={{ height: "100%", width: ((qty / ri[0][1]) * 100) + "%", background: i === 0 ? "linear-gradient(90deg,#f59e0b,#d97706)" : "linear-gradient(90deg,#c0392b,#7b1a0a)", borderRadius: 3, transition: "width 0.6s" }} />
                  </div>
                </div>
              ))}
            </div>
        }
      </>}

      {/* DESEMPENHO GARÇONS */}
      {subAba === "garcons" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>🧑‍🍳 Desempenho dos Garçons</div>
            <button onClick={carregarRelGarcons} disabled={loadingGarcons} style={{ background: "#f0f0f0", border: "none", borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", color: "#555" }}>
              {loadingGarcons ? "⏳" : "↻ Atualizar"}
            </button>
          </div>

          {/* Métricas gerais */}
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <Metrica icon="🧑‍🍳" label="Garçons ativos" valor={relGarcons.length} cor="#7b1a0a" />
            <Metrica icon="🧾" label="Total de vendas" valor={relGarcons.reduce((s,g)=>s+g.vendas,0)} cor="#3b82f6" />
            <Metrica icon="💰" label="Faturamento" valor={fmtBR(relGarcons.reduce((s,g)=>s+g.total,0))} cor="#10b981" />
          </div>

          {relGarcons.length === 0 ? (
            <div style={{ textAlign: "center", padding: "40px 0", color: "#ccc" }}>
              <div style={{ fontSize: 36, marginBottom: 8 }}>🧑‍🍳</div>
              <div>{loadingGarcons ? "Carregando..." : "Nenhum dado encontrado. As vendas do salão precisam ter garçom identificado."}</div>
            </div>
          ) : (
            <>
              {/* Líder */}
              {relGarcons[0] && (
                <div style={{ background: "linear-gradient(135deg,#7b1a0a,#c0392b)", borderRadius: 14, padding: "16px", color: "#fff", display: "flex", alignItems: "center", gap: 14 }}>
                  <div style={{ width: 52, height: 52, borderRadius: "50%", background: "rgba(255,255,255,0.2)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 24, flexShrink: 0 }}>🥇</div>
                  <div>
                    <div style={{ fontSize: 11, opacity: 0.8, textTransform: "uppercase", letterSpacing: 1 }}>Melhor desempenho</div>
                    <div style={{ fontWeight: 800, fontSize: 20 }}>{relGarcons[0].nome}</div>
                    <div style={{ fontSize: 13, opacity: 0.9, marginTop: 2 }}>
                      {fmtBR(relGarcons[0].total)} · {relGarcons[0].vendas} venda{relGarcons[0].vendas !== 1 ? "s" : ""} · ticket médio {fmtBR(relGarcons[0].ticketMedio)}
                    </div>
                  </div>
                </div>
              )}

              {/* Tabela de todos */}
              <div style={{ background: "#fff", borderRadius: 14, padding: "16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 14 }}>📊 Ranking completo</div>
                {relGarcons.map((g, i) => {
                  const maxTotal = relGarcons[0]?.total || 1;
                  const pct = (g.total / maxTotal) * 100;
                  return (
                    <div key={g.nome} style={{ marginBottom: 16, paddingBottom: 16, borderBottom: i < relGarcons.length - 1 ? "1px dashed #f0f0f0" : "none" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8 }}>
                        <div style={{ width: 40, height: 40, borderRadius: "50%", background: corAvatar(g.nome), display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 15, flexShrink: 0 }}>
                          {iniciais(g.nome)}
                        </div>
                        <div style={{ flex: 1 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                            <div style={{ fontWeight: 700, fontSize: 14 }}>
                              {["🥇","🥈","🥉"][i] || `${i+1}º`} {g.nome}
                            </div>
                            <div style={{ fontWeight: 800, fontSize: 15, color: "#7b1a0a" }}>{fmtBR(g.total)}</div>
                          </div>
                          <div style={{ fontSize: 11, color: "#888", marginTop: 2 }}>
                            {g.vendas} venda{g.vendas !== 1 ? "s" : ""} · {g.mesas} mesa{g.mesas !== 1 ? "s" : ""} · ticket médio {fmtBR(g.ticketMedio)}
                            {g.itemMaisVendido && g.itemMaisVendido !== "—" && ` · ❤️ ${g.itemMaisVendido}`}
                          </div>
                        </div>
                      </div>
                      <div style={{ height: 8, background: "#f0f0f0", borderRadius: 4 }}>
                        <div style={{ height: "100%", width: pct + "%", background: i === 0 ? "linear-gradient(90deg,#f59e0b,#d97706)" : "linear-gradient(90deg,#c0392b,#7b1a0a)", borderRadius: 4, transition: "width 0.6s" }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {subAba === "lucro" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>💰 Análise de Lucro</div>
            <button onClick={carregarLucro} disabled={loadingLucro} style={{ background: "#f0f0f0", border: "none", borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", color: "#555" }}>
              {loadingLucro ? "⏳" : "↻ Atualizar"}
            </button>
          </div>

          {!relLucro || loadingLucro ? (
            <div style={{ textAlign: "center", padding: "40px 0", color: "#ccc" }}>
              <div style={{ fontSize: 36, marginBottom: 8 }}>💰</div>
              <div>{loadingLucro ? "Calculando..." : "Clique em Atualizar para carregar."}</div>
            </div>
          ) : (
            <>
              {/* Cards principais */}
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <Metrica icon="💰" label="Faturamento" valor={fmtBR(relLucro.faturamento)} cor="#3b82f6" />
                <Metrica icon="📦" label="Custo total" valor={fmtBR(relLucro.custoTotal)} cor="#f59e0b" />
                <Metrica icon="✅" label="Lucro líquido" valor={fmtBR(relLucro.lucroTotal)} cor={relLucro.lucroTotal >= 0 ? "#10b981" : "#ef4444"} />
                <Metrica icon="📊" label="Margem" valor={relLucro.margem.toFixed(1).replace(".", ",") + "%"} cor={relLucro.margem >= 40 ? "#10b981" : relLucro.margem >= 20 ? "#f59e0b" : "#ef4444"} />
              </div>

              {/* Aviso de itens sem custo cadastrado */}
              {relLucro.semCusto?.length > 0 && (
                <div style={{ background: "#fef3c7", border: "1.5px solid #f59e0b", borderRadius: 12, padding: "10px 14px" }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "#92400e", marginBottom: 4 }}>⚠️ Itens sem custo cadastrado (não incluídos no cálculo)</div>
                  <div style={{ fontSize: 11, color: "#92400e" }}>{relLucro.semCusto.join(", ")}</div>
                  <div style={{ fontSize: 10, color: "#b45309", marginTop: 4 }}>Cadastre o custo desses itens no Estoque para um cálculo mais preciso.</div>
                </div>
              )}

              {/* Lucro por dia */}
              {relLucro.porDia?.length > 0 && (
                <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 12 }}>📅 Lucro por dia</div>
                  {[...relLucro.porDia].reverse().map((d, i) => {
                    const margem = d.faturamento > 0 ? (d.lucro / d.faturamento) * 100 : 0;
                    const corLucro = d.lucro >= 0 ? "#10b981" : "#ef4444";
                    const dataFmt = new Date(d.dia+"T12:00:00").toLocaleDateString("pt-BR", { weekday:"short", day:"2-digit", month:"2-digit" });
                    return (
                      <div key={d.dia} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderBottom: "1px dashed #f0f0f0" }}>
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 13 }}>{dataFmt}</div>
                          <div style={{ fontSize: 11, color: "#888" }}>Fat: {fmtBR(d.faturamento)} · Custo: {fmtBR(d.custo)}</div>
                        </div>
                        <div style={{ textAlign: "right" }}>
                          <div style={{ fontWeight: 800, fontSize: 14, color: corLucro }}>{fmtBR(d.lucro)}</div>
                          <div style={{ fontSize: 10, color: "#888" }}>{margem.toFixed(1).replace(".", ",")}% margem</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Ranking de lucro por item */}
              {relLucro.porItem?.length > 0 && (
                <div style={{ background: "#fff", borderRadius: 14, padding: 16, boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 12 }}>🏆 Lucro por item</div>
                  {relLucro.porItem.slice(0,10).map((it, i) => {
                    const margem = it.faturamento > 0 ? (it.lucro / it.faturamento) * 100 : 0;
                    const maxLucro = relLucro.porItem[0]?.lucro || 1;
                    return (
                      <div key={it.nome} style={{ marginBottom: 12 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 4 }}>
                          <span style={{ fontWeight: i < 3 ? 700 : 400, color: "#333" }}>
                            {["🥇","🥈","🥉"][i] || `${i+1}.`} {it.nome}
                            {!it.temCusto && <span style={{ fontSize: 10, color: "#f59e0b", marginLeft: 4 }}>⚠️ sem custo</span>}
                          </span>
                          <div style={{ textAlign: "right" }}>
                            <span style={{ fontWeight: 700, color: it.lucro >= 0 ? "#10b981" : "#ef4444" }}>{fmtBR(it.lucro)}</span>
                            <span style={{ fontSize: 10, color: "#aaa", marginLeft: 6 }}>{it.qty}x · {margem.toFixed(0)}%</span>
                          </div>
                        </div>
                        <div style={{ height: 6, background: "#f0f0f0", borderRadius: 3 }}>
                          <div style={{ height: "100%", width: Math.max(0, (it.lucro / maxLucro) * 100) + "%", background: i === 0 ? "linear-gradient(90deg,#10b981,#059669)" : "linear-gradient(90deg,#3b82f6,#1d4ed8)", borderRadius: 3 }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

    </div>
  );
}
function Clientes({ pedidos, taxaEntrega = TAXA_ENTREGA_PADRAO }) {
  const [busca, setBusca] = useState(""); const [sel, setSel] = useState(null); const [ord, setOrd] = useState("gasto");
  const cm = {}; pedidos.forEach(p => { if (!cm[p.telefone]) cm[p.telefone] = { nome: p.cliente, telefone: p.telefone, pedidos: [] }; cm[p.telefone].pedidos.push(p); });
  const clientes = Object.values(cm).map(c => {
    const ent = c.pedidos.filter(p => p.status === "entregue");
    const tg = ent.reduce((s, p) => s + totalPedido(p, taxaEntrega), 0);
    const ci = {}; ent.forEach(p => p.itens.forEach(i => { ci[i.nome] = (ci[i.nome] || 0) + (i.qty || 1); }));
    const fav = Object.entries(ci).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n);
    const ds = c.pedidos.map(p => new Date(p.horario)).sort((a, b) => a - b);
    return { ...c, totalGasto: tg, ticketMedio: ent.length > 0 ? tg / ent.length : 0, totalPedidos: c.pedidos.length, entregues: ent.length, primeiroPedido: ds[0], ultimoPedido: ds[ds.length - 1], favoritos: fav };
  });
  const cf = clientes.filter(c => c.nome.toLowerCase().includes(busca.toLowerCase()) || c.telefone.includes(busca)).sort((a, b) => ord === "gasto" ? b.totalGasto - a.totalGasto : ord === "pedidos" ? b.totalPedidos - a.totalPedidos : new Date(b.ultimoPedido) - new Date(a.ultimoPedido));
  const cd = sel ? clientes.find(c => c.telefone === sel) : null;
  if (cd) {
    return (
      <div style={{ padding: "16px 14px", display: "flex", flexDirection: "column", gap: 14 }}>
        <button onClick={() => setSel(null)} style={{ background: "none", border: "none", color: "#7b1a0a", fontWeight: 700, fontSize: 14, cursor: "pointer", textAlign: "left", padding: 0 }}>← Voltar</button>
        <div style={{ background: "#fff", borderRadius: 14, padding: "20px 16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", display: "flex", gap: 14, alignItems: "center" }}>
          <div style={{ width: 56, height: 56, borderRadius: "50%", background: corAvatar(cd.nome), display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 20, flexShrink: 0 }}>{iniciais(cd.nome)}</div>
          <div><div style={{ fontWeight: 800, fontSize: 17, color: "#1a1a1a" }}>{cd.nome}</div><div style={{ fontSize: 13, color: "#888", marginTop: 2 }}>📞 {cd.telefone}</div><div style={{ fontSize: 12, color: "#aaa", marginTop: 2 }}>Cliente desde {dataFmt(cd.primeiroPedido)}</div></div>
        </div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Metrica icon="💰" label="Total gasto" valor={fmtBR(cd.totalGasto)} cor="#10b981" />
          <Metrica icon="📦" label="Pedidos" valor={cd.totalPedidos} sub={cd.entregues + " entregues"} cor="#3b82f6" />
          <Metrica icon="🎯" label="Ticket médio" valor={fmtBR(cd.ticketMedio)} cor="#7b1a0a" />
        </div>
        {cd.favoritos.length > 0 && (
          <div style={{ background: "#fff", borderRadius: 14, padding: "14px 16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 10 }}>❤️ Favoritos</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {cd.favoritos.map((f, i) => <span key={i} style={{ background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a", borderRadius: 20, padding: "4px 12px", fontSize: 12, fontWeight: 600 }}>{["🥇","🥈","🥉"][i]} {f}</span>)}
            </div>
          </div>
        )}
        <div style={{ background: "#fff", borderRadius: 14, padding: "14px 16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)" }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 12 }}>🧾 Histórico</div>
          {[...cd.pedidos].sort((a, b) => new Date(b.horario) - new Date(a.horario)).map(p => (
            <div key={p.id} style={{ borderBottom: "1px solid #f5f5f5", paddingBottom: 12, marginBottom: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 6 }}>
                <div><span style={{ fontWeight: 700, fontSize: 13 }}>Pedido #{p.id}</span><div style={{ fontSize: 11, color: "#aaa", marginTop: 1 }}>{dtFmt(p.horario)}</div></div>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                  <Badge status={p.status} />
                  <span style={{ fontWeight: 800, fontSize: 14, color: "#7b1a0a" }}>{fmtBR(totalPedido(p))}</span>
                  {p.desconto > 0 && <span style={{ fontSize: 11, color: "#8b5cf6" }}>🎟️ -{fmtBR(p.desconto)}</span>}
                </div>
              </div>
              <div style={{ background: "#fafafa", borderRadius: 8, padding: "8px 10px" }}>
                {p.itens.map((it, idx) => <div key={idx} style={{ fontSize: 12, color: "#555", padding: "2px 0", display: "flex", justifyContent: "space-between" }}><span>{it.qty || 1}x {it.nome}</span><span style={{ color: "#999" }}>{fmtBR(((it.qty || 1) * it.preco))}</span></div>)}
              </div>
              {p.obs && <div style={{ fontSize: 12, color: "#92400e", marginTop: 6 }}>⚠️ {p.obs}</div>}
              {p.cupom && <div style={{ fontSize: 11, color: "#8b5cf6", marginTop: 4 }}>🎟️ Cupom: {p.cupom}</div>}
            </div>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div style={{ padding: "16px 14px", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ background: "#fff", borderRadius: 12, padding: "10px 14px", boxShadow: "0 2px 8px rgba(0,0,0,0.07)", display: "flex", alignItems: "center", gap: 8 }}>
        <span>🔍</span><input value={busca} onChange={e => setBusca(e.target.value)} placeholder="Buscar por nome ou telefone..." style={{ border: "none", outline: "none", flex: 1, fontSize: 14, color: "#333", background: "transparent" }} />
      </div>
      <div style={{ display: "flex", gap: 7 }}>
        {[["gasto","💰 Maior gasto"],["pedidos","📦 Mais pedidos"],["recente","🕐 Mais recente"]].map(([k, l]) => (
          <button key={k} onClick={() => setOrd(k)} style={{ flex: 1, padding: "7px 4px", borderRadius: 20, border: "none", background: ord === k ? "#7b1a0a" : "#f0f0f0", color: ord === k ? "#fff" : "#666", fontWeight: ord === k ? 700 : 500, fontSize: 11, cursor: "pointer", whiteSpace: "nowrap" }}>{l}</button>
        ))}
      </div>
      <div style={{ display: "flex", gap: 10 }}>
        <Metrica icon="👥" label="Clientes únicos" valor={clientes.length} cor="#7b1a0a" />
        <Metrica icon="🔁" label="Clientes fiéis" valor={clientes.filter(c => c.totalPedidos > 1).length} sub="2+ pedidos" cor="#8b5cf6" />
      </div>
      {cf.map(c => (
        <div key={c.telefone} onClick={() => setSel(c.telefone)} style={{ background: "#fff", borderRadius: 14, padding: "14px 16px", boxShadow: "0 2px 10px rgba(0,0,0,0.07)", cursor: "pointer", display: "flex", alignItems: "center", gap: 12 }} onMouseEnter={e => e.currentTarget.style.boxShadow = "0 4px 20px rgba(123,26,10,0.12)"} onMouseLeave={e => e.currentTarget.style.boxShadow = "0 2px 10px rgba(0,0,0,0.07)"}>
          <div style={{ width: 46, height: 46, borderRadius: "50%", background: corAvatar(c.nome), display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 16, flexShrink: 0 }}>{iniciais(c.nome)}</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 14, color: "#1a1a1a" }}>{c.nome}</div>
            <div style={{ fontSize: 12, color: "#aaa", marginTop: 1 }}>📞 {c.telefone}</div>
            {c.favoritos.length > 0 && <div style={{ fontSize: 11, color: "#888", marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>❤️ {c.favoritos[0]}{c.favoritos[1] ? ", " + c.favoritos[1] : ""}</div>}
          </div>
          <div style={{ textAlign: "right", flexShrink: 0 }}>
            <div style={{ fontWeight: 800, fontSize: 14, color: "#7b1a0a" }}>{fmtBR(c.totalGasto)}</div>
            <div style={{ fontSize: 11, color: "#888", marginTop: 2 }}>{c.totalPedidos} pedido{c.totalPedidos !== 1 ? "s" : ""}</div>
            <div style={{ fontSize: 10, color: "#bbb", marginTop: 1 }}>{tempoAtras(c.ultimoPedido)}</div>
          </div>
          <div style={{ color: "#ddd", fontSize: 16 }}>›</div>
        </div>
      ))}
    </div>
  );
}

// ── CARD PEDIDO ───────────────────────────────────────────────
function PedidoCard({ pedido, onStatus, onPagamento, expanded, onToggle, atualizando, onEdit, cardapio, taxaEntrega = TAXA_ENTREGA_PADRAO }) {
  const total = totalPedido(pedido, taxaEntrega);
  const sc = STATUS_CONFIG[pedido.status] || STATUS_CONFIG.novo;
  const nxt = { novo: "preparando", preparando: "entrega", entrega: "entregue" }[pedido.status];
  const isNovo = pedido.status === "novo";
  const podeEditar = pedido.status === "novo" || pedido.status === "preparando";

  const [editMode, setEditMode] = useState(false);
  const [editItens, setEditItens] = useState([]);
  const [editObs, setEditObs] = useState("");
  const [addAberto, setAddAberto] = useState(false);
  const [buscaItem, setBuscaItem] = useState("");

  function iniciarEdicao() {
    setEditItens((pedido.itens || []).map(i => ({ ...i, qty: i.qty || 1 })));
    setEditObs(pedido.obs || "");
    setEditMode(true);
    setAddAberto(false);
  }

  function editQty(idx, delta) {
    setEditItens(prev => prev.map((it, i) => i === idx ? { ...it, qty: it.qty + delta } : it).filter(it => it.qty > 0));
  }

  function removerItem(idx) {
    setEditItens(prev => prev.filter((_, i) => i !== idx));
  }

  function adicionarItem(item) {
    const existe = editItens.findIndex(i => i.nome.toLowerCase() === item.nome.toLowerCase());
    if (existe >= 0) {
      setEditItens(prev => prev.map((it, i) => i === existe ? { ...it, qty: it.qty + 1 } : it));
    } else {
      setEditItens(prev => [...prev, { nome: item.nome, preco: item.preco, qty: 1 }]);
    }
    setAddAberto(false);
    setBuscaItem("");
  }

  const editSubtotal = editItens.reduce((s, i) => s + i.qty * i.preco, 0);
  const editTotal = editSubtotal + (Number(taxaEntrega) || 0) - (pedido.desconto || 0);

  const cardapioFiltrado = ordenarCardapio((cardapio || []).filter(c => c.ativo !== false && c.nome.toLowerCase().includes(buscaItem.toLowerCase())));

  return (
    <div className="card-hover fade-in" style={{ background: T.white, borderRadius: T.radius, boxShadow: isNovo ? `0 0 0 1.5px ${T.amber}, 0 4px 16px rgba(212,132,42,0.12)` : T.shadow, overflow: "hidden", opacity: atualizando ? 0.6 : 1, transition: "all 0.25s ease", border: `1px solid ${editMode ? T.blue+"40" : isNovo ? "transparent" : T.grayL}` }}>
      <div onClick={onToggle} style={{ padding: "16px 18px", cursor: "pointer", display: "flex", alignItems: "center", gap: 14, borderLeft: `3px solid ${editMode ? T.blue : sc.color}`, userSelect: "none" }}>
        <div style={{ width: 44, height: 44, borderRadius: T.radiusS, background: editMode ? T.blueL : sc.bg, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, flexShrink: 0 }}>{atualizando ? "⏳" : editMode ? "✏️" : sc.icon}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span className="serif-title" style={{ fontWeight: 700, fontSize: 15, color: T.dark }}>#{pedido.id} — {pedido.cliente}</span>
            {editMode ? <span style={{ background: T.blueL, color: T.blue, borderRadius: 20, padding: "1px 8px", fontSize: 11, fontWeight: 600 }}>Editando</span> : <Badge status={pedido.status} />}
            {pedido.cupom && <span style={{ background: T.purpleL, color: T.purple, borderRadius: 20, padding: "1px 8px", fontSize: 11, fontWeight: 600 }}>🎟️ {pedido.cupom}</span>}
          </div>
          <div style={{ fontSize: 12, color: T.gray, marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>📍 {pedido.endereco}</div>
        </div>
        <div style={{ textAlign: "right", flexShrink: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 15, color: editMode ? T.blue : T.wine }}>{fmtBR(editMode ? editTotal : total)}</div>
          <div style={{ fontSize: 11, color: T.gray, marginTop: 1 }}>⏱️ {pedido.tempoPreparo || "—"}min</div>
          {pedido.pagamento && <div style={{ fontSize: 11, color: T.gray, marginTop: 1 }}>{rotuloForma(formaDoPedido(pedido))}</div>}
        </div>
        <div style={{ color: T.grayL, fontSize: 16, flexShrink: 0 }}>{expanded ? "▴" : "▾"}</div>
      </div>
      {expanded && (
        <div style={{ borderTop: `1px solid ${T.grayL}`, padding: "14px 16px", background: editMode ? T.blueL+"30" : T.grayLL }}>
          <div style={{ background: T.white, borderRadius: T.radiusS, padding: "12px", marginBottom: 12, border: `1px solid ${editMode ? T.blue+"40" : T.grayL}` }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: T.gray, marginBottom: 8, textTransform: "uppercase", letterSpacing: 0.5 }}>{editMode ? "Editando itens" : "Itens do pedido"}</div>
            {editMode ? (
              <>
                {editItens.map((it, i) => (
                  <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 0", borderBottom: `1px solid ${T.grayL}` }}>
                    <button onClick={() => removerItem(i)} style={{ width: 24, height: 24, borderRadius: "50%", border: "none", background: T.redL, color: T.red, fontWeight: 800, fontSize: 14, cursor: "pointer", flexShrink: 0 }}>×</button>
                    <div style={{ flex: 1, fontSize: 13 }}>{it.nome}</div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <button onClick={() => editQty(i, -1)} style={{ width: 26, height: 26, borderRadius: "50%", border: "none", background: T.redL, color: T.red, fontWeight: 800, fontSize: 15, cursor: "pointer" }}>−</button>
                      <span style={{ fontWeight: 800, minWidth: 18, textAlign: "center" }}>{it.qty}</span>
                      <button onClick={() => editQty(i, 1)} style={{ width: 26, height: 26, borderRadius: "50%", border: "none", background: T.greenL, color: T.green, fontWeight: 800, fontSize: 15, cursor: "pointer" }}>+</button>
                    </div>
                    <span style={{ fontWeight: 600, fontSize: 13, minWidth: 60, textAlign: "right" }}>{fmtBR((it.qty * it.preco))}</span>
                  </div>
                ))}
                {editItens.length === 0 && <div style={{ textAlign: "center", padding: 10, color: T.gray, fontSize: 13 }}>Nenhum item</div>}
                {/* Adicionar item */}
                {!addAberto ? (
                  <button onClick={() => setAddAberto(true)} style={{ width: "100%", marginTop: 8, padding: "8px", background: T.greenL, color: T.green, border: `1px dashed ${T.green}`, borderRadius: 8, fontWeight: 600, fontSize: 13, cursor: "pointer" }}>+ Adicionar item</button>
                ) : (
                  <div style={{ marginTop: 8, border: `1px solid ${T.grayL}`, borderRadius: 8, overflow: "hidden" }}>
                    <input value={buscaItem} onChange={e => setBuscaItem(e.target.value)} placeholder="Buscar item..." autoFocus style={{ width: "100%", padding: "8px 10px", border: "none", borderBottom: `1px solid ${T.grayL}`, fontSize: 13, outline: "none", boxSizing: "border-box" }} />
                    <div style={{ maxHeight: 150, overflowY: "auto" }}>
                      {cardapioFiltrado.slice(0, 10).map(c => (
                        <div key={c.id} onClick={() => adicionarItem(c)} style={{ padding: "8px 10px", cursor: "pointer", display: "flex", justifyContent: "space-between", fontSize: 13, borderBottom: `1px solid ${T.grayL}` }}
                          onMouseEnter={e => e.currentTarget.style.background = T.grayLL} onMouseLeave={e => e.currentTarget.style.background = "transparent"}>
                          <span>{c.nome}</span><span style={{ color: T.gray }}>{fmtBR(c.preco)}</span>
                        </div>
                      ))}
                      {cardapioFiltrado.length === 0 && <div style={{ padding: 10, textAlign: "center", color: T.gray, fontSize: 12 }}>Nenhum item encontrado</div>}
                    </div>
                    <button onClick={() => { setAddAberto(false); setBuscaItem(""); }} style={{ width: "100%", padding: 6, background: T.grayL, border: "none", fontSize: 12, cursor: "pointer", color: T.gray }}>Fechar</button>
                  </div>
                )}
                {/* Obs */}
                <div style={{ marginTop: 8 }}>
                  <div style={{ fontSize: 11, color: T.gray, marginBottom: 4 }}>Observação</div>
                  <input value={editObs} onChange={e => setEditObs(e.target.value)} placeholder="Obs do pedido..." style={{ width: "100%", padding: "7px 10px", border: `1px solid ${T.grayL}`, borderRadius: 8, fontSize: 13, outline: "none", boxSizing: "border-box" }} />
                </div>
              </>
            ) : (
              <>
                {(pedido.itens || []).map((it, i) => (
                  <div key={i} style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", borderBottom: `1px solid ${T.grayL}`, fontSize: 13, color: T.dark }}>
                    <span style={{ color: T.gray }}>{it.qty || 1}× <span style={{ color: T.dark }}>{it.nome}</span></span>
                    <span style={{ fontWeight: 600, color: T.dark }}>{fmtBR(((it.qty || 1) * it.preco))}</span>
                  </div>
                ))}
              </>
            )}
            <div style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", fontSize: 12, color: T.gray }}><span>Taxa de entrega</span><span>{fmtBR((Number(taxaEntrega)||0))}</span></div>
            {(editMode ? pedido.desconto : pedido.desconto) > 0 && <div style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", fontSize: 12, color: T.purple }}><span>🎟️ Desconto ({pedido.cupom})</span><span>-{fmtBR(pedido.desconto)}</span></div>}
            <div style={{ display: "flex", justifyContent: "space-between", paddingTop: 8, marginTop: 4, borderTop: `1px solid ${T.grayL}`, fontSize: 15, fontWeight: 700, color: editMode ? T.blue : T.wine }}><span>Total</span><span>{fmtBR(editMode ? editTotal : total)}</span></div>
          </div>
          {!editMode && pedido.obs && <div style={{ background: T.amberL, border: `1px solid ${T.amber}40`, borderRadius: T.radiusS, padding: "8px 12px", marginBottom: 12, fontSize: 13, color: T.amber }}>⚠️ <strong>Obs:</strong> {pedido.obs}</div>}
          <div style={{ fontSize: 12, color: T.gray, marginBottom: 14, display: "flex", gap: 12, flexWrap: "wrap" }}>
            <span>📞 {pedido.telefone}</span>
            <span>🕐 {horaFmt(pedido.horario)}</span>
            {pedido.tempoPreparo && <span>⏱️ ~{pedido.tempoPreparo}min</span>}
          </div>
          {editMode ? (
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => { if (editItens.length === 0) return; onEdit(pedido.id, editItens, editObs); setEditMode(false); }} disabled={atualizando || editItens.length === 0}
                style={{ flex: 1, background: editItens.length > 0 ? `linear-gradient(135deg,${T.green},#1a6b3c)` : T.grayL, color: T.white, border: "none", borderRadius: T.radiusS, padding: "10px 16px", fontWeight: 600, fontSize: 13, cursor: editItens.length > 0 ? "pointer" : "not-allowed", fontFamily:"'DM Sans',sans-serif" }}>
                Salvar alteracao
              </button>
              <button onClick={() => setEditMode(false)} style={{ background: T.white, color: T.gray, border: `1.5px solid ${T.grayL}`, borderRadius: T.radiusS, padding: "10px 16px", fontWeight: 600, fontSize: 13, cursor: "pointer", fontFamily:"'DM Sans',sans-serif" }}>Cancelar</button>
            </div>
          ) : pedido.status !== "entregue" && pedido.status !== "cancelado" && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button onClick={async () => {
                try {
                  const r = await imprimirOuEnfileirar("delivery", pedido);
                  if (r.via === "fila") alert(r.aguardandoImpressora
                    ? "Impressora desconectada: o pedido sai assim que ela reconectar."
                    : "Pedido enviado para a impressora do caixa.");
                } catch (e) {
                  alert("Não foi possível imprimir: " + (e.message || e) + "\nVeja em Config → Impressora.");
                }
              }} style={{ background: T.white, color: T.dark, border: `1.5px solid ${T.grayL}`, borderRadius: T.radiusS, padding: "10px 14px", fontWeight: 600, fontSize: 13, cursor: "pointer", fontFamily:"'DM Sans',sans-serif" }}>🖨️ Imprimir</button>
              {podeEditar && <button onClick={iniciarEdicao} style={{ background: T.white, color: T.blue, border: `1.5px solid ${T.blue}`, borderRadius: T.radiusS, padding: "10px 16px", fontWeight: 600, fontSize: 13, cursor: "pointer", fontFamily:"'DM Sans',sans-serif" }}>✏️ Editar</button>}
              {nxt && <button onClick={() => onStatus(pedido.id, nxt)} disabled={atualizando} style={{ flex: 1, minWidth: 140, background: atualizando ? T.grayL : `linear-gradient(135deg,${T.wineD},${T.wine})`, color: T.white, border: "none", borderRadius: T.radiusS, padding: "10px 16px", fontWeight: 600, fontSize: 13, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", gap: 6, fontFamily:"'DM Sans',sans-serif" }}>{STATUS_CONFIG[nxt].icon} {STATUS_CONFIG[nxt].label}</button>}
              <button onClick={() => onStatus(pedido.id, "cancelado")} disabled={atualizando} style={{ background: T.white, color: T.red, border: `1.5px solid ${T.red}`, borderRadius: T.radiusS, padding: "10px 16px", fontWeight: 600, fontSize: 13, cursor: "pointer", fontFamily:"'DM Sans',sans-serif" }}>❌ Cancelar</button>
            </div>
          )}
          {/* O bot nao pergunta como o cliente vai pagar. O caixa marca aqui; e
              isso que leva o delivery para a soma por forma no fechamento. */}
          {!editMode && (
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 10, fontSize: 12, color: T.gray }}>
              <span style={{ fontWeight: 600 }}>💰 Pagamento:</span>
              {FORMAS_DELIVERY.map(([k, l]) => {
                const ativo = formaDoPedido(pedido) === k;
                return (
                  <button key={k} onClick={() => onPagamento && onPagamento(pedido.id, ativo ? "" : k)} disabled={atualizando || !onPagamento}
                    style={{ background: ativo ? T.wine : T.white, color: ativo ? T.white : T.dark, border: `1.5px solid ${ativo ? T.wine : T.grayL}`, borderRadius: 20, padding: "4px 10px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "'DM Sans',sans-serif" }}>
                    {l}
                  </button>
                );
              })}
              {!pedido.pagamento && <span style={{ fontSize: 11, color: T.amber }}>sem forma informada</span>}
              {formaDoPedido(pedido) === "cartao" && <span style={{ fontSize: 11, color: T.amber }}>cartão sem crédito/débito: marque para a nota</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}


// ── CARDÁPIO DO SALÃO ─────────────────────────────────────────
const CARDAPIO_SALAO = [
  { id:1,  cat:"Tradicionais",    nome:"Alcatra",                 preco:9.00  },
  { id:2,  cat:"Tradicionais",    nome:"Alcatra com legumes",     preco:9.00  },
  { id:3,  cat:"Tradicionais",    nome:"Frango",                  preco:9.00  },
  { id:4,  cat:"Tradicionais",    nome:"Frango com legumes",      preco:9.00  },
  { id:5,  cat:"Tradicionais",    nome:"Tulipa na mostarda",      preco:9.00  },
  { id:6,  cat:"Tradicionais",    nome:"Linguiça",                preco:9.00  },
  { id:7,  cat:"Tradicionais",    nome:"Coraçãozinho de frango",  preco:9.00  },
  { id:8,  cat:"Tradicionais",    nome:"Panceta suína",           preco:9.00  },
  { id:9,  cat:"Tradicionais",    nome:"Pão de alho",             preco:8.00  },
  { id:10, cat:"Especiais",       nome:"Picanha meia lua",        preco:15.00 },
  { id:11, cat:"Especiais",       nome:"Cordeiro",                preco:13.00 },
  { id:12, cat:"Especiais",       nome:"Kafta com queijo",        preco:11.00 },
  { id:13, cat:"Especiais",       nome:"Medalhão frango",         preco:11.00 },
  { id:14, cat:"Especiais",       nome:"Medalhão mignon",         preco:11.00 },
  { id:15, cat:"Especiais",       nome:"Medalhão suíno",          preco:11.00 },
  { id:16, cat:"Especiais",       nome:"Queijo coalho",           preco:10.00 },
  { id:17, cat:"Especiais",       nome:"Churrasco Grego",         preco:18.00 },
  { id:18, cat:"Doces",           nome:"Romeu e Julieta",         preco:11.00 },
  { id:19, cat:"Doces",           nome:"Morango com chocolate",   preco:10.00 },
  { id:20, cat:"Doces",           nome:"Uva com chocolate",       preco:10.00 },
  { id:21, cat:"Acompanhamentos", nome:"Vinagrete",               preco:2.00  },
  { id:22, cat:"Acompanhamentos", nome:"Farofa",                  preco:1.00  },
  { id:23, cat:"Acompanhamentos", nome:"Molho alho",              preco:2.00  },
  { id:24, cat:"Água",            nome:"Água com gás",            preco:4.00  },
  { id:25, cat:"Água",            nome:"Água sem gás",            preco:4.00  },
  { id:26, cat:"Suco",            nome:"Suco 200ml",              preco:6.00  },
  { id:27, cat:"Suco",            nome:"Suco 900ml",              preco:12.00 },
  { id:28, cat:"Refrigerantes",   nome:"Coca-Cola 2L",            preco:14.00 },
  { id:29, cat:"Refrigerantes",   nome:"Coca-Cola Lata",          preco:6.00  },
  { id:30, cat:"Refrigerantes",   nome:"Guaraná Lata",            preco:6.00  },
  { id:31, cat:"Cervejas",        nome:"Sol Long Neck",           preco:8.00  },
  { id:32, cat:"Cervejas",        nome:"Heineken Long Neck",      preco:10.00 },
  { id:33, cat:"Cervejas",        nome:"Brahma Lata",             preco:7.00  },
  { id:34, cat:"Cervejas",        nome:"Chopp",                   preco:10.00 },
  { id:35, cat:"Cervejas",        nome:"Chopp Vinho",             preco:12.00 },
  { id:36, cat:"Energético",      nome:"Monster",                 preco:12.00 },
];


const STATUS_MESA = {
  livre:    { c:"#10b981", bg:"#d1fae5", e:"🍽️", l:"Livre"    },
  ocupada:  { c:"#3b82f6", bg:"#dbeafe", e:"🍢", l:"Ocupada"  },
  chamando: { c:"#f59e0b", bg:"#fef3c7", e:"🔔", l:"Chamando" },
  conta:    { c:"#8b5cf6", bg:"#ede9fe", e:"💳", l:"Conta"    },
};

function totMesa(itens=[]) { return itens.reduce((s,i)=>s+(i.qty||1)*i.preco,0); }
function totMesaCompleta(mesa) {
  const scs = mesa.subComandas || [];
  return scs.reduce((total, sc) =>
    total + totMesa(sc.itens) + (sc.rodadas||[]).reduce((s,r)=>s+totMesa(r.itens),0)
  , 0);
}
// Cada rodada tem um id: o servidor baixa o estoque dela uma vez só, na hora
// em que vai para a cozinha (ou é lançada na conta).
const novoIdRodada = () => "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
// Ids das rodadas que estão sendo pagas: vão junto no fechamento para o
// servidor não baixar de novo o que já saiu na cozinha, mesmo que a mesa dele
// esteja diferente da deste aparelho (Caixa Direto, 17/11/2026)
const idsDasRodadas = (comandas) => (comandas || []).flatMap(sc => (sc?.rodadas || []).map(r => r?.id).filter(Boolean));
// Nomes do cardápio que o item tira do estoque (mesma regra do servidor,
// estoque/baixa.js): ele mesmo e, no lanche, cada espeto. Em minúsculas.
function nomesDoEstoque(it) {
  const espetos = Array.isArray(it?.espetos) && it.espetos.length ? it.espetos : (it?.espeto ? [it.espeto] : []);
  return [it?.nomeBase || it?.nome, ...espetos].map(n => String(n || "").trim().toLowerCase()).filter(Boolean);
}
// Quantidade em estoque, discreta, ao lado do nome do item. Cinza normal;
// laranja no mínimo ou abaixo; vermelho quando acabou.
function EtiquetaEstoque({ info, style }) {
  if (!info) return null;   // item sem estoque cadastrado: nada a mostrar
  const n = info.disponivel;
  const baixo = n > 0 && n <= info.minimo;
  const cor = n <= 0 ? "#dc2626" : baixo ? "#b45309" : "#9ca3af";
  return (
    <span title="Em estoque agora (já desconta o que foi lançado e ainda não foi para a cozinha)"
      style={{ fontSize: 10.5, fontWeight: n <= 0 || baixo ? 700 : 500, color: cor, whiteSpace: "nowrap", ...style }}>
      {n <= 0 ? "sem estoque" : `${n} em estoque`}
    </span>
  );
}
function initSubComanda(id=1) { return {id, label:`Comanda ${id}`, cliente:"", itens:[], rodadas:[]}; }
function initMesa(i) {
  return {id:i+1, status:"livre", garcom:"", obs:"", abertura:null, solicitadoPor:null, solicitadoEm:null,
          subComandas:[initSubComanda(1)]};
}
function initMesaEspecial(id, nome, tipo, icon) {
  return {id, nome, tipo, icon, status:"livre", garcom:"", obs:"", abertura:null, solicitadoPor:null, solicitadoEm:null,
          subComandas:[initSubComanda(1)]};
}
// Mesas fixas do salao. Acima disso sao mesas extras do dia: existem no
// servidor (um registro por mesa) e por isso aparecem em todos os aparelhos.
const MESAS_BASE = 16;
const MESAS_ESPECIAIS_BASE = [
  initMesaEspecial(901, "Funcionários", "funcionarios", "👥"),
  initMesaEspecial(902, "Caixa Direto", "caixa_direto", "🛒"),
];
// Devolve tipo/nome/icone a uma mesa especial que os perdeu. Ao fechar a
// ultima comanda de "Funcionarios" o painel gravava initMesa(900): a 901
// virou mesa comum, foi para o servidor, e todo aparelho passou a mostra-la
// no meio das outras — e a cada recarga o inicializador repunha as especiais
// e as antigas sobravam como comuns (901,902,901,902,...).
function restaurarIdentidade(m) {
  if (!m || m.tipo) return m;
  const base = MESAS_ESPECIAIS_BASE.find(e => e.id === m.id);
  return base ? { ...m, nome: base.nome, tipo: base.tipo, icon: base.icon } : m;
}
// Mesa zerada de verdade, preservando o que ela e
function mesaZerada(m) {
  return m.tipo ? initMesaEspecial(m.id, m.nome, m.tipo, m.icon) : initMesa(m.id - 1);
}
function migrarMesa(m) {
  m = restaurarIdentidade(m);
  if (m.subComandas) return m;
  // migra formato antigo (itens/rodadas/cliente no nível da mesa)
  return {...m, subComandas:[{id:1, label:"Comanda 1", cliente:m.cliente||"", itens:m.itens||[], rodadas:m.rodadas||[]}]};
}
function fmtR(v) { return fmtBR(v); }
// Mesa "Funcionários": o que está nela é consumo da equipe, não venda.
// Fica fora de todo total de faturamento, aberto ou fechado.
const ehMesaEquipe = (m) => m?.tipo === "funcionarios";
const totMesaVenda = (m) => (ehMesaEquipe(m) ? 0 : totMesaCompleta(migrarMesa(m)));
// "Comanda 2 · Ana": com o nome da pessoa, quando tiver
function rotuloComanda(sc) {
  const nome = String(sc?.cliente || "").trim();
  return nome ? `${sc.label} · ${nome}` : (sc?.label || "");
}
// O que uma mesa perde quando volta a ficar livre sem passar pelo initMesa
const MESA_LIBERADA = { status:"livre", abertura:null, garcom:"", solicitadoPor:null, solicitadoEm:null };

// O dia do salao vira as 06:00, nao a meia-noite: a casa fecha 00:00 e uma
// mesa aberta 23:40 nao pode sumir na virada. Mesma regra no servidor.
// Inicio do expediente (06:00 do dia operacional). Mesma regra do servidor.
function inicioDoExpediente(d = new Date()) {
  const x = new Date(d);
  if (x.getHours() < 6) x.setDate(x.getDate() - 1);
  x.setHours(6, 0, 0, 0);
  return x;
}

function diaOperacional(d = new Date()) {
  const x = new Date(d);
  if (x.getHours() < 6) x.setDate(x.getDate() - 1);
  return x.getFullYear() + "-" + String(x.getMonth() + 1).padStart(2, "0") + "-" + String(x.getDate()).padStart(2, "0");
}

// Duas carnes diferentes do mesmo prato sao linhas SEPARADAS na comanda.
// Antes o agrupamento era so por id, entao "Lanche (picanha)" e
// "Lanche (kafta)" viravam a mesma linha e um dos precos se perdia.
// Une a lista de vendas do servidor com a que esta em memoria neste aparelho.
//
// O servidor e a verdade: ele devolve exatamente o periodo aberto do caixa.
// A regra antiga tratava toda venda local que o servidor nao devolvia como
// "pendente de envio" e a guardava para sempre. Como a mesa so fecha depois
// do POST dar certo, nunca existiu venda pendente de verdade — o que ficava
// ali era venda de ONTEM (ou de um caixa ja fechado). Resultado na tela:
// "Salao R$ 115" ao lado de "Pagamentos R$ 892".
//
// So se preserva o que fechou nos ultimos instantes: a venda pode ter
// entrado no banco depois que esta consulta saiu do aparelho.
const JANELA_VENDA_RECENTE_MS = 2 * 60 * 1000;
function mesclarVendasServidor(locais, servidor, agora = Date.now()) {
  const ids = new Set(servidor.map(v => String(v._id)));
  const limite = agora - JANELA_VENDA_RECENTE_MS;
  const recemFechadas = (locais || []).filter(v =>
    !ids.has(String(v._id)) && new Date(v.fechamento).getTime() >= limite
  );
  const porFechamento = (a, b) => new Date(a.fechamento) - new Date(b.fechamento);
  return [...servidor, ...recemFechadas].sort(porFechamento);
}

function chaveItem(it) { return String(it?.id) + "|" + (it?.variacao || ""); }
// Linha da comanda ainda não enviada: o mesmo item com observação diferente
// ("sem salada") é outra linha, para a cozinha saber qual unidade é qual.
// Conta, resumo e pagamento continuam somando pelo chaveItem.
function chaveLinha(it) { return chaveItem(it) + "|" + String(it?.nota || "").trim().toLowerCase(); }

// ── Dois aparelhos na mesma mesa (o servidor respondeu 409) ──────
// Antes, o aparelho que chegava por ultimo jogava fora o que tinha lancado
// e ficava com a versao do servidor. A rodada ja tinha saido na cozinha e
// sumia da conta ("pedido nao aparece", 27 e 28/11/2026). Agora junta tres
// versoes da mesa:
//   base   = o que este aparelho sabia que estava no servidor
//   local  = como a mesa esta aqui, com o que ainda nao foi enviado
//   remota = como o servidor esta agora, com o que o outro aparelho fez
// Em cada pedaco ganha quem mudou em relacao a base. Se os dois mudaram,
// nada se perde: rodada nova dos dois lados fica, e a quantidade pendente
// soma as duas mudancas. Se a remota ja tem o que foi feito aqui (o envio
// chegou mas a resposta se perdeu), nada duplica.
const CAMPOS_DA_MESA = ["status", "garcom", "obs", "abertura", "solicitadoPor", "solicitadoEm"];
function mesclarMesa(base, local, remota) {
  const igual = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  // Tres vias de um valor: quem mudou ganha; os dois mudaram, fica o daqui
  const tresVias = (b, l, r) => (igual(l, b) ? r : igual(r, b) ? l : l);
  const B = base || {}, L = local || {}, R = remota || {};
  const comandas = (m) => (Array.isArray(m?.subComandas) ? m.subComandas : []);
  const porId = (lista) => new Map((lista || []).map(x => [x.id, x]));
  const qtdNaLista = (lista, k) => (lista || []).filter(x => chaveLinha(x) === k).reduce((s, x) => s + (Number(x.qty) || 1), 0);
  // "2x Alcatra + 1x Coca" independente da ordem: para achar pedido repetido
  const assinatura = (itens) => JSON.stringify(Object.entries((itens || []).reduce((acc, x) => {
    const k = chaveLinha(x); acc[k] = (acc[k] || 0) + (Number(x.qty) || 1); return acc;
  }, {})).sort());

  // Itens ainda nao enviados: tres vias na quantidade de cada linha
  function mesclarItens(bi = [], li = [], ri = []) {
    const chaves = [...new Set([...(ri || []), ...(li || [])].map(chaveLinha))];
    const saida = [];
    for (const k of chaves) {
      const b = qtdNaLista(bi, k), l = qtdNaLista(li, k), r = qtdNaLista(ri, k);
      const q = l === b ? r : r === b ? l : l === r ? l : Math.max(0, r + (l - b));
      if (q <= 0) continue;
      const modelo = (l !== b ? li : ri).find(x => chaveLinha(x) === k) || (li || []).find(x => chaveLinha(x) === k) || (ri || []).find(x => chaveLinha(x) === k);
      saida.push({ ...modelo, qty: q });
    }
    return saida;
  }

  // Rodadas: cada uma tem id proprio
  function mesclarRodadas(bc, lc, rc) {
    const br = bc?.rodadas || [], lr = lc?.rodadas || [], rr = rc?.rodadas || [];
    const mb = porId(br), ml = porId(lr), mr = porId(rr);
    const saida = [];
    for (const r of rr) {
      const b = mb.get(r.id), l = ml.get(r.id);
      if (!b) { saida.push(r); continue; }                  // nova do outro aparelho (ou eco da daqui)
      if (!l) { if (!igual(r, b)) saida.push(r); continue; } // apagada aqui: sai, se ninguem mexeu nela la
      saida.push(tresVias(b, l, r));
    }
    // O mesmo pendente mandado a cozinha nos dois aparelhos ao mesmo tempo
    // vira uma rodada so (a conta nao pode cobrar duas vezes)
    const pendenteDaBase = assinatura(bc?.itens);
    const novasDeLa = rr.filter(r => !mb.has(r.id) && !ml.has(r.id)).map(r => assinatura(r.itens));
    for (const l of lr) {
      // Estava na base e saiu do servidor: foi paga ou trocada de mesa la. Nao volta.
      if (mr.has(l.id) || mb.has(l.id)) continue;
      const sig = assinatura(l.itens);
      const repetida = (bc?.itens || []).length && sig === pendenteDaBase && novasDeLa.includes(sig);
      if (!repetida) saida.push(l);
    }
    return saida;
  }

  function mesclarComanda(b, l, r) {
    return {
      ...r,
      label: tresVias(b?.label, l.label, r.label),
      cliente: tresVias(b?.cliente ?? "", l.cliente ?? "", r.cliente ?? ""),
      itens: mesclarItens(b?.itens, l.itens, r.itens),
      rodadas: mesclarRodadas(b, l, r),
    };
  }

  const scB = porId(comandas(B)), scL = porId(comandas(L)), scR = porId(comandas(R));
  const saida = [];
  const renomear = [];
  for (const r of comandas(R)) {
    const b = scB.get(r.id), l = scL.get(r.id);
    if (!l) {
      if (b && igual(r, b)) continue;   // removida aqui e ninguem mexeu nela la
      saida.push(r);                    // nova la, ou mexida la depois que saiu daqui
      continue;
    }
    // Os dois aparelhos criaram uma "Comanda N" ao mesmo tempo, para pessoas
    // diferentes: a daqui ganha outro numero em vez de virar uma comanda so
    const ambasNovas = !b;
    const nadaEmComum = !(l.rodadas || []).some(x => (r.rodadas || []).some(y => y.id === x.id));
    const clientesDiferentes = String(l.cliente || "").trim() && String(r.cliente || "").trim()
      && String(l.cliente).trim().toLowerCase() !== String(r.cliente).trim().toLowerCase();
    if (ambasNovas && nadaEmComum && clientesDiferentes) { saida.push(r); renomear.push(l); continue; }
    saida.push(mesclarComanda(b, l, r));
  }
  for (const l of comandas(L)) {
    if (scR.has(l.id)) continue;
    const b = scB.get(l.id);
    if (!b) { saida.push(l); continue; }   // comanda nova daqui
    // Saiu do servidor (paga ou trocada de mesa em outro aparelho): volta so
    // o que foi lancado aqui depois disso
    const rodadasNovas = (l.rodadas || []).filter(x => !(b.rodadas || []).some(y => y.id === x.id));
    const itens = mesclarItens(b.itens, l.itens, []);
    if (rodadasNovas.length || itens.length) saida.push({ ...l, itens, rodadas: rodadasNovas });
  }
  for (const l of renomear) {
    const id = Math.max(0, ...saida.map(s => Number(s.id) || 0)) + 1;
    saida.push({ ...l, id, label: /^Comanda \d+$/.test(l.label || "") ? `Comanda ${id}` : l.label });
  }

  const mesa = { ...R, ...(L.tipo ? { tipo: L.tipo, nome: L.nome, icon: L.icon } : {}), id: L.id ?? R.id };
  for (const c of CAMPOS_DA_MESA) mesa[c] = tresVias(B[c], L[c], R[c]);
  mesa.subComandas = saida.length ? saida : [{ id: 1, label: "Comanda 1", cliente: "", itens: [], rodadas: [] }];
  const temAlgo = mesa.subComandas.some(s => (s.itens || []).length || (s.rodadas || []).length);
  if (temAlgo && (!mesa.status || mesa.status === "livre")) {
    mesa.status = "ocupada";
    mesa.abertura = mesa.abertura || L.abertura || R.abertura || new Date().toISOString();
    mesa.garcom = mesa.garcom || L.garcom || R.garcom || "";
  }
  return mesa;
}
// fim mesclarMesa

// Envio e consulta das mesas com prazo. Sem prazo, um pedido que nunca
// responde (internet caiu sem erro) prendia a fila de envio do aparelho.
const PRAZO_SYNC_MS = 10000;
// Depois disso sem conseguir sincronizar, a tela avisa
const ALERTA_SYNC_MS = 20000;
async function fetchComPrazo(url, opts = {}, ms = PRAZO_SYNC_MS) {
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const t = ctl ? setTimeout(() => ctl.abort(), ms) : null;
  try { return await authFetch(url, ctl ? { ...opts, signal: ctl.signal } : opts); }
  finally { if (t) clearTimeout(t); }
}
const NOTAS_RAPIDAS = ["sem salada", "sem cebola", "sem vinagrete", "sem molho", "bem passado", "mal passado", "sem sal"];

// Soma linhas iguais (mesmo item e mesma variacao) numa lista so
function juntarItens(lista) {
  return (lista || []).reduce((acc, it) => {
    const ex = acc.find(i => chaveItem(i) === chaveItem(it));
    if (ex) ex.qty += (it.qty || 1);
    else acc.push({ ...it, qty: it.qty || 1 });
    return acc;
  }, []);
}

// Pagamento parcial: tira da mesa so as quantidades pagas. Comeca pelas
// rodadas mais antigas (o que ja foi servido) e so depois mexe no que ainda
// nao foi para a cozinha. Nao muda nada fora das comandas escolhidas.
function removerItensPagos(mesa, indices, pagos) {
  const falta = {};
  (pagos || []).forEach(p => { const k = chaveItem(p); falta[k] = (falta[k] || 0) + (p.qty || 1); });
  const tirar = (lista) => (lista || [])
    .map(it => {
      const k = chaveItem(it), q = it.qty || 1;
      const t = Math.min(q, falta[k] || 0);
      if (t > 0) falta[k] -= t;
      return { ...it, qty: q - t };
    })
    .filter(it => it.qty > 0);
  const subComandas = (mesa.subComandas || []).map((sc, i) => {
    if (!indices.includes(i)) return sc;
    const rodadas = (sc.rodadas || []).map(r => ({ ...r, itens: tirar(r.itens) })).filter(r => r.itens.length);
    const itens = tirar(sc.itens);
    return { ...sc, rodadas, itens };
  });
  return { ...mesa, subComandas };
}

// Itens em ordem alfabetica dentro de cada categoria. Antes a ordem era a de
// cadastro: cada item novo entrava no fim e o garcom perdia a referencia.
// Em "Todos" as categorias seguem a ordem das abas, e dentro delas o nome.
const compNome = (a, b) => String(a?.nome || "").localeCompare(String(b?.nome || ""), "pt-BR", { sensitivity: "base" });
// Abas de categoria em ordem alfabetica, com "Todos" preso na frente. Antes
// era a ordem de cadastro e quem procurava "Cervejas" varria a barra inteira.
function ordenarCategorias(lista) {
  const resto = [...new Set(lista)].filter(c => c && c !== "todos")
    .sort((a, b) => String(a).localeCompare(String(b), "pt-BR", { sensitivity: "base" }));
  return ["todos", ...resto];
}
// grupoDe junta categorias numa aba só (no salão, Tradicionais, Especiais e
// Doces viram "Espetos"): dentro do grupo vale só o nome, para "Alcatra" e
// "Alcatra com queijo" ficarem juntas (pedido dos donos, 03/11/2026).
function ordenarCardapio(lista, ordemCats = [], grupoDe = (c) => c) {
  const idx = (c) => { const i = ordemCats.indexOf(grupoDe(c)); return i < 0 ? 999 : i; };
  return [...lista].sort((a, b) => (idx(a.cat || a.categoria) - idx(b.cat || b.categoria)) || compNome(a, b));
}

// Credito e debito sao botoes separados porque vao separados na nota fiscal.
// No caixa e nos relatorios os dois somam como "cartao" (normalizarFormaPag).
const FORMAS_PAG = [["pix","🟢 Pix"],["credito","💳 Crédito"],["debito","💳 Débito"],["dinheiro","💵 Dinheiro"]];
const NOME_PAG = { pix: "Pix", cartao: "Cartão", credito: "Crédito", debito: "Débito", dinheiro: "Dinheiro", misto: "Misto", cortesia: "Cortesia" };

// ── Cortesia (pedido dos donos, 09/12/2026) ──
// O dono marca no fechamento quantas unidades de um item a casa deu. O item
// continua na venda com a quantidade toda (saiu do estoque e vai na nota);
// `it.cortesia` diz quantas não foram cobradas. O servidor refaz a conta.
function qtdCortesia(it) {
  return Math.min(it?.qty || 1, Math.max(0, Math.floor(Number(it?.cortesia) || 0)));
}
// " (cortesia)" quando o item todo foi dado; " (1 cortesia)" quando foi parte
function rotuloCortesia(it) {
  const c = qtdCortesia(it);
  return !c ? "" : c >= (it.qty || 1) ? " (cortesia)" : ` (${c} cortesia)`;
}
function valorCortesia(itens) {
  return parseFloat((itens || []).reduce((s, it) => s + qtdCortesia(it) * (Number(it.preco) || 0), 0).toFixed(2));
}
// O que o servidor já sabe fazer (/health → recursos). O painel sai no
// Vercel na hora e o servidor só reinicia depois do fechamento: até lá o
// painel esconde o que o servidor velho recusaria. Lê de novo sempre que
// `ativo` volta a ser verdadeiro (ex.: cada vez que a tela de fechar abre).
function useRecursosServidor(ativo = true) {
  const [recursos, setRecursos] = useState([]);
  useEffect(() => {
    if (!ativo) return;
    let vivo = true;
    fetch(BACKEND_URL + "/health")
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (vivo) setRecursos(Array.isArray(d?.recursos) ? d.recursos : []); })
      .catch(() => {});
    return () => { vivo = false; };
  }, [ativo]);
  return recursos;
}

// Aplica a escolha da tela (chaveItem -> unidades) nos itens que vão ser pagos
function marcarCortesia(itens, mapa) {
  return (itens || []).map(it => {
    const { cortesia: _antiga, ...resto } = it;
    const c = Math.min(it.qty || 1, Math.max(0, Math.floor(Number(mapa?.[chaveItem(it)]) || 0)));
    return c ? { ...resto, cortesia: c } : resto;
  });
}
const MODALIDADES_CARTAO = ["credito", "debito"];

// { tipo: "credito" } -> { tipo: "cartao", cartao: "credito" }, igual ao servidor
function normalizarFormaPag(p) {
  return MODALIDADES_CARTAO.includes(p?.tipo) ? { ...p, tipo: "cartao", cartao: p.tipo } : p;
}
// Botao/linha que representa o pagamento gravado. Cartao antigo, sem
// modalidade, abre como credito (e como a nota declarava ate entao).
function chaveFormaPag(p) {
  return p?.tipo === "cartao" ? (MODALIDADES_CARTAO.includes(p.cartao) ? p.cartao : "credito") : p?.tipo;
}
function nomeDoPagamento(p) {
  if (p?.tipo === "cartao" && MODALIDADES_CARTAO.includes(p.cartao)) return NOME_PAG[p.cartao];
  return NOME_PAG[p?.tipo] || p?.tipo || "";
}

// Texto para recibo e mensagem: "Pix" ou "Pix R$ 30,00 + Dinheiro R$ 20,00"
function descrevePagamento(pagamentos, pagamentoSimples) {
  if (!Array.isArray(pagamentos) || pagamentos.length === 0) return NOME_PAG[pagamentoSimples] || pagamentoSimples || "";
  if (pagamentos.length === 1) return nomeDoPagamento(pagamentos[0]);
  return pagamentos.map(p => `${nomeDoPagamento(p)} ${fmtR(p.valor)}`).join(" + ");
}
// O faturamento nasce escondido: a tela do caixa fica de frente para o salao e
// quem passa ve o numero. O olhinho mostra ate a proxima recarga — a escolha
// nao e guardada de proposito, senao voltava a ficar aberto o dia inteiro.
function BotaoOlho({ aberto, onClick }) {
  const rotulo = aberto ? "Esconder valor" : "Mostrar valor";
  return (
    <button type="button" onClick={e => { e.stopPropagation(); onClick(); }} title={rotulo} aria-label={rotulo}
      style={{ background: "transparent", border: "none", cursor: "pointer", padding: 0, fontSize: 14, lineHeight: 1, opacity: 0.85 }}>
      {aberto ? "🙈" : "👁️"}
    </button>
  );
}
const VALOR_OCULTO = "R$ ••••";

function tempoAberto(abertura) {
  if(!abertura) return null;
  const m = Math.floor((Date.now()-new Date(abertura))/60000);
  if(m<60) return m+"min"; return Math.floor(m/60)+"h"+(m%60>0?(m%60)+"min":"");
}

// ── SALÃO INTEGRADO ───────────────────────────────────────────
// ── TROCA DE MESA ─────────────────────────────────────────────
// O cliente sentou, pediu e depois quis mudar de mesa. Antes nao tinha como:
// era lancar tudo de novo na mesa nova. A troca e feita pelo servidor nas duas
// mesas de uma vez (backend/salao/transferencia.js).
const nomeDaMesa = (m) => m?.nome || `Mesa ${m?.id}`;
const AVISO_COZINHA_MIN = 40;   // pedido enviado ha menos que isso pode estar no fogo

function TrocaDeMesa({ mesa, mesas, onVoltar, onConfirmar }) {
  const comandas = mesa.subComandas || [];
  const [modo, setModo] = useState("tudo");
  const [escolhidas, setEscolhidas] = useState([]);
  const [destinoId, setDestinoId] = useState(null);
  const [avisarManual, setAvisarManual] = useState(null);
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState("");

  const vao = modo === "tudo" ? comandas : comandas.filter(sc => escolhidas.includes(sc.id));
  const vaiTudo = vao.length === comandas.length;
  const temPedidoNaCozinha = vao.some(sc => (sc.rodadas || []).length);
  const pedidoRecente = vao.some(sc => (sc.rodadas || []).some(r => Date.now() - new Date(r.hora).getTime() < AVISO_COZINHA_MIN * 60000));
  const avisar = temPedidoNaCozinha && (avisarManual ?? pedidoRecente);
  const opcoes = mesas.filter(m => !m.tipo && m.id !== mesa.id);
  const destino = opcoes.find(m => m.id === destinoId) || null;
  const ocupada = (m) => m.status !== "livre" || totMesaCompleta(migrarMesa(m)) > 0;
  const pronto = !!destino && vao.length > 0 && !enviando;
  const totalComanda = (sc) => totMesa(sc.itens) + (sc.rodadas || []).reduce((t, r) => t + totMesa(r.itens), 0);

  let resumo = "";
  if (destino) {
    const quem = vao.map(sc => sc.cliente ? `${sc.label} (${sc.cliente})` : sc.label).join(", ");
    const verbo = vao.length > 1 ? "vão" : "vai";
    if (!ocupada(destino)) {
      resumo = vaiTudo
        ? `Tudo da ${nomeDaMesa(mesa)} vai para a mesa ${destino.id}: pedidos, garçom e horário de chegada. A ${nomeDaMesa(mesa)} fica livre.`
        : `${quem} ${verbo} para a mesa ${destino.id}. O resto continua na ${nomeDaMesa(mesa)}.`;
    } else {
      const la = (destino.subComandas || []).map(x => x.cliente).filter(Boolean).join(", ");
      resumo = `A mesa ${destino.id} já está ocupada${la ? ` (${la})` : ""}. `
        + `${!vaiTudo ? quem : vao.length > 1 ? `As comandas da ${nomeDaMesa(mesa)}` : `A comanda da ${nomeDaMesa(mesa)}${vao[0]?.cliente ? ` (${vao[0].cliente})` : ""}`}`
        + ` ${vao.length > 1 ? "entram" : "entra"} nela`
        + (vao.length > 1 ? ", cada uma com a sua conta." : " com a conta separada.")
        + (vaiTudo ? ` A ${nomeDaMesa(mesa)} fica livre.` : "");
    }
  }

  async function confirmar() {
    if (!pronto) return;
    setEnviando(true); setErro("");
    try { await onConfirmar(destino.id, modo === "tudo" ? [] : escolhidas, avisar); }
    catch (e) { setErro(e.message || "Não foi possível trocar de mesa."); setEnviando(false); }
  }

  const card = {background:"#fff",borderRadius:14,padding:"14px",boxShadow:"0 2px 10px rgba(0,0,0,0.07)",marginBottom:10};
  const titulo = {fontWeight:700,fontSize:12,color:"#888",marginBottom:10,textTransform:"uppercase"};
  const opcao = (ativo) => ({flex:1,padding:"10px 8px",borderRadius:10,border:`2px solid ${ativo?"#7b1a0a":"#e5e7eb"}`,background:ativo?"#fdf2f0":"#fff",color:ativo?"#7b1a0a":"#555",fontWeight:700,fontSize:13,cursor:"pointer"});

  return (
    <div style={{background:T.cream,minHeight:"100%"}}>
      <div style={{background:"linear-gradient(135deg,#6b1c0e,#8b2510)",color:"#fff",padding:"12px 16px"}}>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <button onClick={onVoltar} style={{background:"rgba(255,255,255,0.2)",border:"none",color:"#fff",borderRadius:8,padding:"5px 10px",fontWeight:700,fontSize:13,cursor:"pointer"}}>← Voltar</button>
          <div style={{flex:1}}>
            <div style={{fontWeight:800,fontSize:18}}>🔀 Trocar de mesa</div>
            <div style={{fontSize:12,opacity:0.8}}>{nomeDaMesa(mesa)} · {fmtR(totMesaCompleta(mesa))}</div>
          </div>
        </div>
      </div>

      <div style={{padding:"12px 14px"}}>
        {comandas.length > 1 && (
          <div style={card}>
            <div style={titulo}>O que vai mudar de mesa?</div>
            <div style={{display:"flex",gap:8}}>
              <button onClick={() => { setModo("tudo"); setErro(""); }} style={opcao(modo === "tudo")}>A mesa inteira</button>
              <button onClick={() => { setModo("algumas"); setErro(""); }} style={opcao(modo === "algumas")}>Só algumas comandas</button>
            </div>
            {modo === "algumas" && (
              <div style={{marginTop:10}}>
                {comandas.map(c => {
                  const marcada = escolhidas.includes(c.id);
                  return (
                    <label key={c.id} style={{display:"flex",alignItems:"center",gap:10,padding:"9px 4px",borderBottom:"1px dashed #f0f0f0",cursor:"pointer",fontSize:14}}>
                      <input type="checkbox" checked={marcada} onChange={() => setEscolhidas(p => marcada ? p.filter(x => x !== c.id) : [...p, c.id])} style={{width:18,height:18,accentColor:"#7b1a0a"}} />
                      <span style={{flex:1}}><strong>{c.label}</strong>{c.cliente ? ` · ${c.cliente}` : ""}</span>
                      <span style={{fontWeight:700,color:"#7b1a0a"}}>{fmtR(totalComanda(c))}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div style={card}>
          <div style={titulo}>Para qual mesa?</div>
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(64px,1fr))",gap:8}}>
            {opcoes.map(m => {
              const sel = m.id === destinoId, ocup = ocupada(m);
              return (
                <button key={m.id} onClick={() => { setDestinoId(m.id); setErro(""); }} style={{background:sel?"#7b1a0a":"#fff",color:sel?"#fff":"#1a1a1a",border:`2px solid ${sel?"#7b1a0a":ocup?"#93c5fd":"#e5e7eb"}`,borderRadius:12,padding:"8px 4px",cursor:"pointer",textAlign:"center"}}>
                  <div style={{fontWeight:800,fontSize:17}}>{m.id}</div>
                  <div style={{fontSize:10,fontWeight:700,color:sel?"#fde68a":ocup?"#1d4ed8":"#10b981"}}>{ocup ? "Ocupada" : "Livre"}</div>
                </button>
              );
            })}
          </div>
        </div>

        {resumo && (
          <div style={{background:destino && ocupada(destino) ? "#eff6ff" : "#ecfdf5",border:`1.5px solid ${destino && ocupada(destino) ? "#93c5fd" : "#6ee7b7"}`,borderRadius:12,padding:"12px 14px",fontSize:13,lineHeight:1.5,color:"#1f2937",marginBottom:10}}>
            {resumo}
          </div>
        )}

        {destino && temPedidoNaCozinha && (
          <label style={{display:"flex",alignItems:"flex-start",gap:10,background:"#fff",borderRadius:12,padding:"12px 14px",marginBottom:10,cursor:"pointer",fontSize:13,boxShadow:"0 2px 10px rgba(0,0,0,0.05)"}}>
            <input type="checkbox" checked={avisar} onChange={e => setAvisarManual(e.target.checked)} style={{width:18,height:18,marginTop:1,accentColor:"#7b1a0a"}} />
            <span>🖨️ <strong>Avisar a cozinha</strong> que os pedidos agora são da mesa {destino.id}
              <span style={{display:"block",fontSize:11,color:"#888",marginTop:2}}>Imprime um aviso curto. Vem marcado quando tem pedido enviado nos últimos {AVISO_COZINHA_MIN} minutos.</span>
            </span>
          </label>
        )}

        {erro && <div style={{background:"#fee2e2",border:"1px solid #fca5a5",borderRadius:10,padding:"10px 12px",fontSize:13,color:"#991b1b",marginBottom:10}}>{erro}</div>}

        <button onClick={confirmar} disabled={!pronto} style={{width:"100%",background:pronto?"linear-gradient(135deg,#7b1a0a,#c0392b)":"#ccc",color:"#fff",border:"none",borderRadius:12,padding:"14px 0",fontWeight:800,fontSize:15,cursor:pronto?"pointer":"not-allowed",marginBottom:8}}>
          {enviando ? "Trocando..." : destino ? `🔀 Confirmar: ${nomeDaMesa(mesa)} → mesa ${destino.id}` : "Escolha a mesa"}
        </button>
        <button onClick={onVoltar} style={{width:"100%",background:"none",border:"none",color:"#999",fontSize:13,cursor:"pointer",padding:"6px 0"}}>Cancelar</button>
      </div>
    </div>
  );
}

// ── LIBERAR MESA SEM COBRAR (so o adm) ───────────────────────
// Para mesa presa com conta ja paga, ou pedido cancelado. Nao gera venda.
function BotaoLiberarMesa({ mesa, onLiberada }) {
  const [aberto, setAberto] = useState(false);
  const [motivo, setMotivo] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState("");

  async function liberar() {
    if (motivo.trim().length < 5) { setErro("Diga o motivo (ex.: conta já paga, pedido cancelado)."); return; }
    setEnviando(true); setErro("");
    try {
      const r = await authFetch(BACKEND_URL + "/mesas/" + mesa.id + "/liberar", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ motivo: motivo.trim() }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.status === 404) setErro("O servidor ainda não tem esta função. Atualize o servidor (git pull na VPS).");
      else if (!r.ok) setErro(d.erro || "Não foi possível liberar a mesa.");
      else { setAberto(false); setMotivo(""); onLiberada(d.versao ?? null, d.dados ?? null); }
    } catch { setErro("Sem conexão: a mesa não foi liberada."); }
    setEnviando(false);
  }

  if (!aberto) {
    return (
      <button onClick={() => setAberto(true)} style={{ background: "none", border: "none", color: "#9ca3af", fontSize: 12, cursor: "pointer", padding: "4px 0", textDecoration: "underline" }}>
        🔓 Liberar mesa sem cobrar
      </button>
    );
  }
  return (
    <div style={{ background: "#fff7ed", border: "1.5px solid #fdba74", borderRadius: 12, padding: 12, fontSize: 12, color: "#7c2d12", lineHeight: 1.5 }}>
      <div>Libera a mesa <strong>sem registrar venda</strong>. Use só se a conta já foi paga ou o pedido foi cancelado. O que está na mesa fica guardado, com o motivo.</div>
      <input value={motivo} onChange={e => setMotivo(e.target.value)} placeholder="Motivo (ex.: conta já paga no caixa)"
        style={{ width: "100%", marginTop: 8, padding: "8px 10px", border: "1.5px solid #fdba74", borderRadius: 8, fontSize: 13, boxSizing: "border-box" }} />
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button onClick={liberar} disabled={enviando} style={{ flex: 2, background: "#c2410c", color: "#fff", border: "none", borderRadius: 8, padding: "9px 0", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>
          {enviando ? "Liberando..." : `Liberar mesa ${mesa.id}`}
        </button>
        <button onClick={() => { setAberto(false); setErro(""); }} style={{ flex: 1, background: "#f0f0f0", color: "#555", border: "none", borderRadius: 8, padding: "9px 0", fontWeight: 600, fontSize: 12, cursor: "pointer" }}>Voltar</button>
      </div>
      {erro && <div style={{ marginTop: 8, color: "#b91c1c", fontWeight: 600 }}>{erro}</div>}
    </div>
  );
}

// ── AVISO: CONECTAR A IMPRESSORA DE NOVO ─────────────────────
// Depois que a pagina recarrega, o Chrome do celular nao deixa reconectar
// sozinho — so com um toque de alguem. Antes isso ficava escondido atras de
// "Reconectar" -> erro -> "Parear de novo", e os tickets paravam na fila sem
// ninguem perceber. Aparece em qualquer aba, so no aparelho da impressora.
function AvisoConectarImpressora() {
  const [st, setSt] = useState(() => impressora.status());
  const [fechado, setFechado] = useState(false);
  const [erro, setErro] = useState("");
  const [ocupado, setOcupado] = useState(false);
  useEffect(() => { const sair = impressora.onStatus(setSt); return () => { sair(); }; }, []);
  if (!st.precisaParear || fechado) return null;

  // Lista completa do Chrome, a mesma do primeiro pareamento: a lista
  // filtrada pelo nome nao foi testada com a impressora de verdade.
  async function conectar() {
    setErro(""); setOcupado(true);
    try { await impressora.conectar(); }
    catch (e) {
      const cancelou = e?.name === "NotFoundError" || String(e).toLowerCase().includes("cancel");
      setErro(cancelou
        ? "A impressora não apareceu na lista? Confira se ela está ligada e perto, e toque de novo."
        : (e.message || "Não foi possível conectar"));
    }
    setOcupado(false);
  }
  const botao = { background: "#fff", color: "#b91c1c", border: "none", borderRadius: 9, padding: "8px 14px", fontWeight: 800, fontSize: 13, cursor: "pointer", flexShrink: 0 };
  return (
    <div style={{ position: "fixed", top: 0, left: 0, right: 0, zIndex: 99990, background: "linear-gradient(135deg,#b91c1c,#dc2626)", color: "#fff", padding: "10px 14px", boxShadow: "0 4px 16px rgba(0,0,0,0.25)", fontFamily: "'DM Sans',sans-serif" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 200px", fontSize: 13, lineHeight: 1.35 }}>
          <strong>🖨️ Impressora desligada deste aparelho.</strong> Os pedidos ficam guardados e saem assim que ela voltar.
        </div>
        <button onClick={conectar} disabled={ocupado} style={botao}>{ocupado ? "Conectando..." : "Conectar impressora"}</button>
        <button onClick={() => setFechado(true)} aria-label="Fechar aviso" style={{ background: "none", border: "none", color: "#fff", fontSize: 20, cursor: "pointer", padding: "0 4px", flexShrink: 0 }}>×</button>
      </div>
      {erro && <div style={{ fontSize: 12, marginTop: 6, color: "#fde68a" }}>{erro}</div>}
    </div>
  );
}

// ── SITUAÇÃO DA IMPRESSORA NO MAPA DO SALÃO ──────────────────
// Quem cuida do caixa ve na hora se a impressora caiu e quantos tickets estao
// esperando, sem precisar entrar em Config.
function ChipImpressora({ podeReenviar }) {
  const [st, setSt] = useState(() => impressora.status());
  const [fila, setFila] = useState({ pendentes: 0, erros: 0 });
  const [ocupado, setOcupado] = useState(false);
  const [aviso, setAviso] = useState("");
  useEffect(() => { const sair = impressora.onStatus(setSt); return () => { sair(); }; }, []);
  useEffect(() => {
    let vivo = true;
    async function ler() {
      try {
        const r = await authFetch(BACKEND_URL + "/impressao/status");
        if (r.ok && vivo) setFila(await r.json());
      } catch {}
    }
    ler();
    const t = setInterval(ler, 10000);
    return () => { vivo = false; clearInterval(t); };
  }, []);

  const pendentes = fila.pendentes || 0, erros = fila.erros || 0;
  if (!st.salva && !st.conectada && !pendentes && !erros) return null;

  async function reconectar() {
    setOcupado(true); setAviso("");
    const r = await impressora.reconectarAuto();
    if (r?.erro) setAviso(r.erro);
    setOcupado(false);
  }
  async function parear() {
    setAviso("");
    try { await impressora.conectar(); }
    catch (e) { if (!String(e).includes("cancel")) setAviso(e.message || "Não foi possível conectar"); }
  }
  async function reenviar() {
    try {
      const r = await authFetch(BACKEND_URL + "/impressao/erros/reenviar", { method: "POST" });
      if (r.status === 404) setAviso("Atualize o servidor (git pull na VPS) para usar isto.");
      else if (r.ok) setFila(f => ({ pendentes: (f.pendentes || 0) + (f.erros || 0), erros: 0 }));
    } catch {}
  }

  const cor = st.conectada ? "#34d399" : st.reconectando ? "#fbbf24" : st.salva ? "#f87171" : "#cbd5e1";
  const texto = st.conectada ? "Impressora ok"
    : st.reconectando ? "Reconectando impressora..."
    : st.salva ? "Impressora desconectada"
    : "Impressora do caixa";
  const botao = { background: "rgba(255,255,255,0.9)", color: "#7b1a0a", border: "none", borderRadius: 7, padding: "3px 8px", fontWeight: 700, fontSize: 11, cursor: "pointer" };

  return (
    <div style={{ background: "rgba(255,255,255,0.15)", borderRadius: 10, padding: "5px 10px", fontSize: 12, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", border: st.salva && !st.conectada && !st.reconectando ? "1px solid #f87171" : "1px solid transparent" }}>
      <span style={{ width: 8, height: 8, borderRadius: "50%", background: cor, flexShrink: 0 }} />
      <span style={{ fontWeight: 700 }}>🖨️ {texto}</span>
      {pendentes > 0 && <span style={{ opacity: 0.9 }}>· {pendentes} na fila</span>}
      {erros > 0 && <span style={{ color: "#fecaca", fontWeight: 700 }}>· {erros} não saíram</span>}
      {st.salva && !st.conectada && !st.reconectando && !st.precisaParear && (
        <button onClick={reconectar} disabled={ocupado} style={botao}>{ocupado ? "..." : "Reconectar"}</button>
      )}
      {st.salva && !st.conectada && !st.reconectando && (aviso || st.precisaParear) && impressora.isSupported() && (
        <button onClick={parear} style={botao}>{st.precisaParear ? "Conectar impressora" : "Parear de novo"}</button>
      )}
      {podeReenviar && erros > 0 && <button onClick={reenviar} style={botao}>Imprimir de novo</button>}
      {aviso && <span style={{ width: "100%", fontSize: 11, color: "#fde68a" }}>{aviso}</span>}
    </div>
  );
}

// ── RESUMO DA MESA ──────────────────────────────────────────
// Tudo o que a mesa consumiu, somado, com o total. Antes a mesa mostrava
// pedido por pedido e o total ficava so no canto do cabecalho.
function ResumoMesa({ mesa }) {
  const scs = mesa.subComandas || [];
  const itens = juntarItens(scs.flatMap(s => [...(s.rodadas || []).flatMap(r => r.itens || []), ...(s.itens || [])]));
  if (itens.length === 0) return null;
  const qtd = itens.reduce((q, i) => q + (i.qty || 1), 0);
  const naoEnviados = scs.reduce((q, s) => q + (s.itens || []).reduce((n, i) => n + (i.qty || 1), 0), 0);
  const porComanda = scs
    .map(s => ({ id: s.id, label: s.label, cliente: s.cliente, total: totMesa(s.itens) + (s.rodadas || []).reduce((t, r) => t + totMesa(r.itens), 0) }))
    .filter(c => c.total > 0);
  const total = totMesaCompleta(mesa);
  return (
    <div style={{background:"#fff",borderRadius:14,padding:"14px 16px",boxShadow:"0 2px 10px rgba(0,0,0,0.07)",marginBottom:10,border:"1.5px solid #f0c040"}}>
      <div style={{fontWeight:700,fontSize:12,color:"#888",marginBottom:8,textTransform:"uppercase"}}>🧾 Resumo da mesa · {qtd} {qtd === 1 ? "item" : "itens"}</div>
      {itens.map(it => (
        <div key={chaveItem(it)} style={{display:"flex",alignItems:"baseline",gap:8,fontSize:13,padding:"4px 0",borderBottom:"1px dashed #f3f3f3"}}>
          <span style={{fontWeight:800,minWidth:30}}>{it.qty}x</span>
          <span style={{flex:1,minWidth:0}}>{it.nome}</span>
          <span style={{fontSize:11,color:"#999",whiteSpace:"nowrap"}}>{fmtR(Number(it.preco) || 0)}</span>
          <span style={{fontWeight:700,minWidth:70,textAlign:"right",whiteSpace:"nowrap"}}>{fmtR(it.qty * (Number(it.preco) || 0))}</span>
        </div>
      ))}
      {porComanda.length > 1 && (
        <div style={{marginTop:8,paddingTop:6,borderTop:"1px solid #f0f0f0"}}>
          {porComanda.map(c => (
            <div key={c.id} style={{display:"flex",justifyContent:"space-between",fontSize:12,color:"#666",padding:"2px 0"}}>
              <span>{c.label}{c.cliente ? ` · ${c.cliente}` : ""}</span>
              <span style={{fontWeight:700}}>{fmtR(c.total)}</span>
            </div>
          ))}
        </div>
      )}
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginTop:8,paddingTop:10,borderTop:"2px solid #7b1a0a",color:"#7b1a0a"}}>
        <span style={{fontSize:15,fontWeight:800}}>Total da mesa</span>
        <span style={{fontSize:22,fontWeight:900}}>{fmtR(total)}</span>
      </div>
      {naoEnviados > 0 && (
        <div style={{fontSize:11,color:"#b45309",marginTop:4}}>
          Inclui {naoEnviados} {naoEnviados === 1 ? "item que ainda não foi enviado" : "itens que ainda não foram enviados"} à cozinha
        </div>
      )}
    </div>
  );
}

// ── EDITOR DE RODADAS (ITENS JÁ ENVIADOS À COZINHA) ─────────
function RodadasEditor({ rodadas, isDono, onSave, onReimprimir, onMandarCozinha }) {
  // Detecta rodada recém-adicionada (últimos 5 segundos)
  const agora = Date.now();
  function isRecente(hora) { return agora - new Date(hora).getTime() < 5000; }
  const [editIdx, setEditIdx] = useState(null);
  const [editItens, setEditItens] = useState([]);
  const [reimprimindo, setReimprimindo] = useState(null);

  // Segura o botao uns segundos: dois toques nao mandam dois tickets
  async function imprimir(r, ri) {
    if (reimprimindo !== null) return;
    setReimprimindo(ri);
    try { await (r.semCozinha ? onMandarCozinha(r, ri) : onReimprimir(r)); }
    finally { setTimeout(() => setReimprimindo(null), 2500); }
  }

  function iniciarEdicao(ri) {
    setEditItens((rodadas[ri].itens || []).map(i => ({ ...i, qty: i.qty || 1 })));
    setEditIdx(ri);
  }

  function salvar() {
    const novasRodadas = rodadas.map((r, i) => i === editIdx ? { ...r, itens: editItens, editadoEm: new Date().toISOString() } : r);
    onSave(novasRodadas);
    setEditIdx(null);
  }

  function chgEditQty(idx, delta) {
    setEditItens(prev => prev.map((it, i) => i === idx ? { ...it, qty: it.qty + delta } : it).filter(it => it.qty > 0));
  }

  return (
    <div style={{background:"#fff",borderRadius:14,padding:"14px 16px",boxShadow:"0 2px 10px rgba(0,0,0,0.07)",marginBottom:8}}>
      <div style={{fontWeight:700,fontSize:12,color:"#888",marginBottom:8,textTransform:"uppercase"}}>📋 Lançados na conta</div>
      {rodadas.map((r, ri) => {
        const recente = isRecente(r.hora);
        return (
        <div key={ri} style={{marginBottom:8,paddingBottom:8,borderBottom:"1px dashed #f0f0f0",borderRadius:recente?10:0,background:recente?"#d1fae5":"transparent",padding:recente?"8px 10px":"0",transition:"background 1s ease",border:recente?"1.5px solid #10b981":"none"}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:4}}>
            <div style={{fontSize:11,color:recente?"#065f46":"#aaa"}}>
              {recente && "✅ "} Rodada {ri+1} — {new Date(r.hora).toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"})}
              {/* Item lancado direto na conta (bebida, porcao ja entregue) nao passou pela cozinha */}
              <span style={{marginLeft:6,fontWeight:700,color:r.semCozinha?"#0e7490":"#6d28d9"}}>{r.semCozinha ? "· só na conta" : "· cozinha"}</span>
              {recente && <span style={{fontWeight:700,marginLeft:6}}>{r.semCozinha ? "Lançado!" : "Enviado!"}</span>}
              {r.editadoEm && <span style={{color:"#f59e0b",marginLeft:6}}>(editado)</span>}
            </div>
            {editIdx !== ri && (
              <div style={{display:"flex",gap:6,flexShrink:0}}>
                {(r.semCozinha ? onMandarCozinha : onReimprimir) && (
                  <button onClick={() => imprimir(r, ri)} disabled={reimprimindo !== null}
                    style={{background:r.semCozinha?"#ecfeff":"#f5f3ff",color:r.semCozinha?"#0e7490":"#6d28d9",border:"none",borderRadius:6,padding:"3px 8px",fontSize:11,fontWeight:600,cursor:"pointer",opacity:reimprimindo !== null && reimprimindo !== ri ? 0.5 : 1}}>
                    {reimprimindo === ri ? "🖨️ Enviado" : r.semCozinha ? "🔥 Mandar p/ cozinha" : "🖨️ Reimprimir"}
                  </button>
                )}
                {isDono && (
                  <button onClick={() => iniciarEdicao(ri)} style={{background:"#eff6ff",color:"#1d4ed8",border:"none",borderRadius:6,padding:"3px 8px",fontSize:11,fontWeight:600,cursor:"pointer"}}>✏️ Editar</button>
                )}
              </div>
            )}
          </div>
          {editIdx === ri ? (
            <div>
              {editItens.map((it, ii) => (
                <div key={ii} style={{display:"flex",alignItems:"center",gap:6,padding:"4px 0",borderBottom:"1px solid #f8f8f8"}}>
                  <button onClick={() => setEditItens(prev => prev.filter((_, i) => i !== ii))} style={{width:22,height:22,borderRadius:"50%",border:"none",background:"#fee2e2",color:"#ef4444",fontWeight:800,fontSize:12,cursor:"pointer",flexShrink:0}}>×</button>
                  <div style={{flex:1,fontSize:12}}>{it.nome}{it.nota&&<div style={{fontSize:11,color:"#c2410c",fontWeight:700}}>📝 {it.nota}</div>}</div>
                  <div style={{display:"flex",alignItems:"center",gap:4}}>
                    <button onClick={() => chgEditQty(ii, -1)} style={{width:24,height:24,borderRadius:"50%",border:"none",background:"#fee2e2",color:"#ef4444",fontWeight:800,fontSize:14,cursor:"pointer"}}>−</button>
                    <span style={{fontWeight:800,minWidth:16,textAlign:"center",fontSize:13}}>{it.qty}</span>
                    <button onClick={() => chgEditQty(ii, 1)} style={{width:24,height:24,borderRadius:"50%",border:"none",background:"#d1fae5",color:"#10b981",fontWeight:800,fontSize:14,cursor:"pointer"}}>+</button>
                  </div>
                </div>
              ))}
              {editItens.length === 0 && <div style={{textAlign:"center",padding:6,color:"#ccc",fontSize:12}}>Todos os itens removidos</div>}
              <div style={{display:"flex",gap:6,marginTop:6}}>
                <button onClick={salvar} style={{flex:1,background:"linear-gradient(135deg,#2D7A4F,#1a6b3c)",color:"#fff",border:"none",borderRadius:8,padding:"7px",fontWeight:600,fontSize:12,cursor:"pointer"}}>Salvar</button>
                <button onClick={() => setEditIdx(null)} style={{background:"#f0f0f0",color:"#666",border:"none",borderRadius:8,padding:"7px 12px",fontWeight:600,fontSize:12,cursor:"pointer"}}>Cancelar</button>
              </div>
            </div>
          ) : (
            <>
              {r.itens.map((it, ii) => (
                <div key={ii} style={{display:"flex",justifyContent:"space-between",gap:8,fontSize:12,color:"#555",padding:"2px 0"}}>
                  <span>{it.qty||1}x {it.nome}{it.nota&&<span style={{display:"block",fontSize:11,color:"#c2410c",fontWeight:700}}>📝 {it.nota}</span>}</span>
                  <span style={{whiteSpace:"nowrap"}}>{fmtR((it.qty||1) * (Number(it.preco) || 0))}</span>
                </div>
              ))}
              <div style={{display:"flex",justifyContent:"space-between",fontSize:12,fontWeight:700,color:"#333",paddingTop:3}}>
                <span>Subtotal do pedido</span>
                <span>{fmtR(totMesa(r.itens))}</span>
              </div>
            </>
          )}
        </div>
      );
      })}
      {rodadas.length > 1 && (
        <div style={{display:"flex",justifyContent:"space-between",fontSize:13,fontWeight:800,color:"#7b1a0a",paddingTop:4}}>
          <span>Total lançado</span>
          <span>{fmtR(rodadas.reduce((t, r) => t + totMesa(r.itens), 0))}</span>
        </div>
      )}
    </div>
  );
}

function SalaoIntegrado({ cardapio: cardapioExterno, perfilSalao, setPerfilSalao, mesasSalao, setMesasSalao, faturadoSalao, setFaturadoSalao, selSalao, setSelSalao, telaSalaoGlobal, setTelaSalaoGlobal, isDono, historicoSalao = [], setHistoricoSalao, onSairApp, garcomLogado, onMesaEditada, onMesaRemovida, onMesaAtualizada, onTransferirMesa }) {
  // Um lugar so para "quanto custa agora" (o modo evento saiu em 11/2026)
  const precoItem = (item) => item.preco;
  const perfil = perfilSalao;
  // Quem pode lancar pedido na comanda. Na espetaria o caixa tambem anota —
  // deixar isso so para garcom travava a operacao quando ninguem entrava
  // com login de garcom.
  const podeLancar = perfil === "garcom" || perfil === "caixa" || isDono;

  // Quando a termica nao entra, o app abria a janela do navegador em silencio
  // e parecia que "nao da para imprimir na termica". Agora diz o motivo.
  function avisarSemTermica(erro) {
    if (erro) msgSalao("Impressora Bluetooth falhou: " + erro, "#f59e0b");
    else if (!impressora.isSupported()) msgSalao("Este navegador nao tem Bluetooth. Use o Chrome no Android.", "#f59e0b");
    else msgSalao("Impressora nao pareada neste aparelho. Va em Config -> Impressora", "#f59e0b");
  }
  function avisarImpressao(r, textoAqui) {
    if (r.via === "local") { if (textoAqui) msgSalao(textoAqui); }
    else if (r.aguardandoImpressora) msgSalao("🖨️ Impressora desconectada: o ticket sai assim que ela reconectar", "#f59e0b");
    else msgSalao("🖨️ Enviado para a impressora do caixa");
  }
  const setPerfil = setPerfilSalao;
  const mesas = mesasSalao;
  const setMesas = setMesasSalao;
  const faturado = faturadoSalao;
  const setFaturado = setFaturadoSalao;
  const [verFat, setVerFat] = useState(false);   // faturamento escondido ate clicar no olhinho
  // Ultima comanda paga, para reimprimir o comprovante de conferencia.
  // Antes, depois de confirmar o pagamento a tela voltava para o mapa e nao
  // existia mais nenhum caminho para tirar aquele ticket.
  const [ultimaVenda, setUltimaVenda] = useState(null);

  // Imprime o comprovante de uma venda ja paga: impressora deste aparelho,
  // senao a fila do caixa, senao a janela do navegador.
  async function imprimirComprovante(venda, avisar = true) {
    if (!venda) return;
    try {
      const r = await imprimirOuEnfileirar("recibo", venda);
      if (avisar) avisarImpressao(r, "✅ Comprovante impresso!");
      return;
    } catch (e) { console.warn("Falha ao imprimir:", e.message); if (avisar) avisarSemTermica(e.message); }

    const win = abrirJanelaImpressao("width=400,height=600");
    if (!win) return;
    const linhas = (venda.itens || []).map(it => `<div class="l"><span>${it.qty||1}x ${it.nome}${rotuloCortesia(it)}</span><span>${fmtBR((((it.qty||1)*(it.preco||0))))}</span></div>`).join("");
    const pagos = Array.isArray(venda.pagamentos) && venda.pagamentos.length
      ? venda.pagamentos.map(pg => `<div class="l"><span>${nomeDoPagamento(pg)}</span><span>${fmtBR((Number(pg.valor)||0))}</span></div>`).join("")
      : `<div class="l"><span>Pagamento</span><span>${venda.pagamentoTexto || venda.pagamento || ""}</span></div>`;
    win.document.write(`<!DOCTYPE html><html><head><title>Comprovante Mesa ${venda.mesa}</title><style>
      body{font-family:'Courier New',monospace;padding:20px;max-width:320px;margin:0 auto}
      h2{text-align:center;font-size:16px;margin:0 0 4px}
      .sub{text-align:center;font-size:12px;color:#666;margin-bottom:14px}
      .l{display:flex;justify-content:space-between;font-size:13px;padding:3px 0;border-bottom:1px dashed #eee}
      .t{display:flex;justify-content:space-between;font-size:15px;font-weight:bold;padding:8px 0;border-top:2px solid #000;margin-top:8px}
      .info{font-size:12px;color:#555;margin-bottom:10px}
      .rodape{text-align:center;font-size:11px;color:#999;margin-top:16px}
      @media print{button{display:none}}
    </style></head><body>
      <h2>👑 Império dos Espetos</h2>
      <div class="sub">Comprovante — Mesa ${venda.mesa}${venda.subComanda ? " · " + venda.subComanda : ""}</div>
      <div class="info">${venda.cliente && venda.cliente !== "—" ? "Cliente: " + venda.cliente + "<br>" : ""}${venda.garcom && venda.garcom !== "—" ? "Garçom: " + venda.garcom + "<br>" : ""}Fechamento: ${new Date(venda.fechamento).toLocaleString("pt-BR")}</div>
      ${linhas}
      ${Number(venda.cortesia) > 0 ? `<div class="l"><span>Cortesia</span><span>- ${fmtBR(Number(venda.cortesia))}</span></div>` : ""}
      ${Number(venda.desconto) > 0 ? `<div class="l"><span>Desconto${venda.descontoInfo ? " (" + venda.descontoInfo + ")" : ""}</span><span>- ${fmtBR(Number(venda.desconto))}</span></div>` : ""}
      <div class="t"><span>TOTAL</span><span>${fmtBR(Number(venda.total || 0))}</span></div>
      ${Number(venda.gorjeta) > 0 ? `<div class="l"><span>Gorjeta</span><span>+ ${fmtBR(Number(venda.gorjeta))}</span></div>` : ""}
      ${pagos}
      ${Number(venda.troco) > 0 ? `<div class="l"><span>Recebido em dinheiro</span><span>${fmtBR(Number(venda.recebidoDinheiro))}</span></div><div class="t"><span>TROCO</span><span>${fmtBR(Number(venda.troco))}</span></div>` : ""}
      ${Number(venda.dinheiroDevolvido) > 0 ? `<div class="t"><span>TROCO EM DINHEIRO</span><span>${fmtBR(Number(venda.dinheiroDevolvido))}</span></div>` : ""}
      <div class="rodape">Obrigado pela visita!</div>
      <br><button onclick="window.print()" style="width:100%;padding:10px;font-size:14px;cursor:pointer">🖨️ Imprimir</button>
    </body></html>`);
    win.document.close();
    setTimeout(() => win.print(), 400);
  }
  const sel = selSalao;
  const setSel = setSelSalao;
  const telaSalao = telaSalaoGlobal;
  const setTelaSalao = setTelaSalaoGlobal;

  // ── ESTOQUE NA COMANDA (pedido da dona, 23/11/2026: "para não acabar
  // vendendo algo que não tenha em estoque"). Lê só as quantidades (o garçom
  // também vê) enquanto a tela de lançar ou a comanda está aberta.
  const [saldos, setSaldos] = useState(null);
  const verSaldos = telaSalao === "adicionar" || telaSalao === "comanda";
  const lerSaldos = useCallback(async () => {
    try {
      const r = await authFetch(BACKEND_URL + "/estoque/saldos");
      if (r.ok) setSaldos((await r.json()).saldos || {});
    } catch { /* sem rede: fica o último número lido */ }
  }, []);
  useEffect(() => {
    if (!verSaldos) return;
    lerSaldos();
    const t = setInterval(lerSaldos, 20000);
    return () => clearInterval(t);
  }, [verSaldos, lerSaldos]);
  // Foi para a cozinha: o item deixa de contar como "lançado" na hora, mas o
  // servidor só baixa quando a mesa chega lá. Lê de novo logo depois.
  const totalRodadas = (mesasSalao || []).reduce((s, m) => s + (m.subComandas || []).reduce((t, x) => t + (x.rodadas || []).length, 0), 0);
  useEffect(() => {
    if (!verSaldos) return;
    const t = setTimeout(lerSaldos, 2500);
    return () => clearTimeout(t);
  }, [totalRodadas, verSaldos, lerSaldos]);
  // O estoque só baixa quando vai para a cozinha. O que já está lançado nas
  // comandas (de todas as mesas) e ainda não foi sai da conta aqui, para o
  // número mostrar o que de fato sobra.
  const pendentesEstoque = {};
  for (const m of mesasSalao || []) for (const s of m.subComandas || []) for (const it of s.itens || []) {
    for (const n of nomesDoEstoque(it)) pendentesEstoque[n] = (pendentesEstoque[n] || 0) + (Number(it.qty) || 1);
  }
  // { disponivel, minimo } do que limita o item (no lanche, o pão e o espeto)
  const estoqueDe = (nomes) => {
    if (!saldos) return null;
    let melhor = null;
    for (const n of nomes) {
      const s = saldos[n];
      if (!s) continue;
      const disponivel = s.disponivel - (pendentesEstoque[n] || 0);
      if (!melhor || disponivel < melhor.disponivel) melhor = { disponivel, minimo: s.minimo };
    }
    return melhor;
  };
  const [catFiltro, setCatFiltro] = useState("todos");
  const [pagSalao, setPagSalao] = useState("pix");
  const [varAberta, setVarAberta] = useState(null);   // item com a escolha de carne aberta
  // Lanche sendo montado: espeto -> quantidade. Enquanto nao confirma, nao
  // entra na comanda. Antes cada toque lancava um lanche inteiro e a base era
  // cobrada de novo; o certo e uma base so, com 1, 2 ou 3 espetos.
  const [montagem, setMontagem] = useState({});
  const abrirEscolha = (id) => { setVarAberta(id); setMontagem({}); };
  // Comanda paga em mais de uma forma (metade dinheiro, metade pix)
  const [pagDividido, setPagDividido] = useState(false);
  // Lista de lancamentos: [{tipo, valor}]. Era um campo fixo por forma, e
  // duas pessoas pagando metade no cartao nao cabiam — so existia um lugar
  // para lancar cartao.
  const [linhasPag, setLinhasPag] = useState([]);
  const linhasPadrao = () => FORMAS_PAG.map(([tipo]) => ({ tipo, valor: "" }));
  // Troco: o operador informa quanto o cliente entregou em dinheiro e o
  // sistema mostra o que devolver. So aparece quando ha dinheiro no pagamento.
  const [recebidoDin, setRecebidoDin] = useState("");

  // Desconto no fechamento. Tres jeitos de dizer a mesma coisa:
  //   percentual -> "10% no pix"
  //   valor      -> "tira R$ 5"
  //   total      -> "deu 51, cobra 50" (o mais natural para arredondar)
  // Desconto e gorjeta sao do administrador. Com dois logins (adm e salao),
  // o garcom nem chega nesta tela — ele so solicita o fechamento.
  const podeAjustarValor = isDono;

  const [descModo, setDescModo] = useState("nenhum");
  const [descValor, setDescValor] = useState("");

  // Gorjeta. Vem DEPOIS do desconto e nao entra no faturamento — e dinheiro
  // que entrou e e da equipe. O modo "recebido" e o caso real do balcao:
  // o cliente mandou R$ 60 numa conta de R$ 51, a diferenca e gorjeta.
  const [gorjModo, setGorjModo] = useState("nenhum");
  const [gorjValor, setGorjValor] = useState("");

  function calcGorjeta(totalComanda) {
    const vazio = { valor: 0, texto: "", erro: null };
    if (gorjModo === "nenhum" || !gorjValor) return vazio;

    if (gorjModo === "percentual") {
      const pct = parseFloat(String(gorjValor).replace(",", ".")) || 0;
      if (pct <= 0) return vazio;
      if (pct > 100) return { ...vazio, erro: "Percentual acima de 100%" };
      return { valor: parseFloat((totalComanda * pct / 100).toFixed(2)), texto: `${pct}%`, erro: null };
    }

    if (gorjModo === "valor") {
      const v = parseMoedaGlobal(gorjValor);
      if (v <= 0) return vazio;
      if (v > totalComanda) return { ...vazio, erro: "Gorjeta maior que a própria conta. Confira." };
      return { valor: v, texto: fmtR(v), erro: null };
    }

    // "recebido": o caixa digita quanto entrou e a diferença vira gorjeta
    const recebido = parseMoedaGlobal(gorjValor);
    if (recebido <= 0) return vazio;
    if (recebido < totalComanda) return { ...vazio, erro: `Recebido é menor que a conta (${fmtR(totalComanda)}) — isso seria desconto, não gorjeta` };
    const v = parseFloat((recebido - totalComanda).toFixed(2));
    if (v > totalComanda) return { ...vazio, erro: "Gorjeta maior que a própria conta. Confira." };
    return { valor: v, texto: `recebeu ${fmtR(recebido)}`, erro: null };
  }

  function calcDesconto(subtotal) {
    const vazio = { valor: 0, texto: "", erro: null };
    if (descModo === "nenhum" || !descValor) return vazio;

    if (descModo === "percentual") {
      const pct = parseFloat(String(descValor).replace(",", ".")) || 0;
      if (pct <= 0) return vazio;
      if (pct > 100) return { ...vazio, erro: "Percentual acima de 100%" };
      return { valor: parseFloat((subtotal * pct / 100).toFixed(2)), texto: `${pct}%`, erro: null };
    }

    if (descModo === "valor") {
      const v = parseMoedaGlobal(descValor);
      if (v <= 0) return vazio;
      if (v > subtotal) return { ...vazio, erro: "Desconto maior que a conta" };
      return { valor: v, texto: fmtR(v), erro: null };
    }

    // "total": o operador digita quanto vai cobrar e o desconto sai da conta
    const alvo = parseMoedaGlobal(descValor);
    if (alvo <= 0) return vazio;
    if (alvo > subtotal) return { ...vazio, erro: "Valor maior que a conta" };
    return { valor: parseFloat((subtotal - alvo).toFixed(2)), texto: `arredondado para ${fmtR(alvo)}`, erro: null };
  }

  // Campos de pagamento do registro. Aceita a lista nova e cai no modo antigo
  // (uma forma so) quando ninguem passa nada.
  function resumoPagamento(pagamentos, total) {
    // Credito/debito viram "cartao" com a modalidade ao lado, como o servidor
    // grava. Sem isso o cartao sumia da soma por forma ate a proxima leitura.
    const lista = (Array.isArray(pagamentos) && pagamentos.length
      ? pagamentos
      : [{ tipo: pagSalao, valor: parseFloat((Number(total)||0).toFixed(2)) }]).map(normalizarFormaPag);
    return {
      pagamento: lista.length === 1 ? lista[0].tipo : "misto",
      pagamentos: lista,
      pagamentoTexto: descrevePagamento(lista, pagSalao),   // so para o recibo
    };
  }
  // Comanda toda em cortesia: ninguém pagou, não há forma de pagamento
  // (o servidor grava assim também)
  function pagamentoDoRegistro(pagamentos, valor, cortesia) {
    if (cortesia > 0 && valor <= 0.005) return { pagamento: "cortesia", pagamentos: [], pagamentoTexto: "Cortesia" };
    return resumoPagamento(pagamentos, valor);
  }

  function limparPagamento() {
    setFecharTudo(false);
    setParcialAtivo(false);
    setSelParcial({});
    setCortesiaAberta(false);
    setSelCortesia({});
    setPagDividido(false);
    setLinhasPag([]);
    setRecebidoDin("");
    setDevolverDin("");
    setDescModo("nenhum");
    setDescValor("");
    setGorjModo("nenhum");
    setGorjValor("");
  }

  // Monta o que vai para o servidor e diz quanto ainda falta lancar
  function montarPagamentos(total) {
    if (!pagDividido) {
      return { pagamentos: [{ tipo: pagSalao, valor: parseFloat(total.toFixed(2)) }], falta: 0 };
    }
    const lista = linhasPag
      .map(l => ({ tipo: l.tipo, valor: parseMoedaGlobal(l.valor) }))
      .filter(p => p.valor > 0);
    const soma = lista.reduce((acc, p) => acc + p.valor, 0);
    return { pagamentos: lista, falta: parseFloat((total - soma).toFixed(2)) };
  }

  // Quanto da comanda foi em dinheiro, quanto o cliente entregou e o troco.
  // "falta" > 0 quer dizer que o operador digitou menos que a parte em
  // dinheiro — quase sempre dedo errado, entao a comanda nao fecha assim.
  function calcTroco(pagamentos) {
    const emDinheiro = (pagamentos || []).filter(p => p.tipo === "dinheiro").reduce((s, p) => s + (Number(p.valor) || 0), 0);
    const recebido = parseMoedaGlobal(recebidoDin);
    if (emDinheiro <= 0 || recebido <= 0) return { emDinheiro, recebido: 0, troco: 0, falta: 0 };
    const dif = parseFloat((recebido - emDinheiro).toFixed(2));
    return { emDinheiro, recebido, troco: Math.max(0, dif), falta: Math.max(0, -dif) };
  }
  // O que vai junto da venda (recibo e conferencia do caixa)
  function infoTroco(pagamentos) {
    const t = calcTroco(pagamentos);
    return t.recebido > 0 && t.falta === 0 ? { recebidoDinheiro: t.recebido, troco: t.troco } : {};
  }
  function textoDevolvido(devolvido) {
    return devolvido > 0 ? ` · Devolver ${fmtR(devolvido)} em dinheiro` : "";
  }
  function textoTroco(pagamentos) {
    const t = calcTroco(pagamentos);
    return t.recebido > 0 && t.falta === 0 && t.troco > 0 ? ` · Troco ${fmtR(t.troco)}` : "";
  }
  const [divSalao, setDivSalao] = useState(1);
  // Mesa com duas comandas que na hora de pagar viram uma conta so. Antes o
  // botao "Fechar mesa inteira" fechava tudo na hora, sem passar pelo
  // pagamento: ia como pix e sem desconto, gorjeta nem divisao.
  const [fecharTudo, setFecharTudo] = useState(false);
  // Pagamento de parte da comanda: quantidade escolhida de cada item
  const [parcialAtivo, setParcialAtivo] = useState(false);
  const [selParcial, setSelParcial] = useState({});   // chaveItem -> quantidade a pagar agora
  // Cortesia: chaveItem -> unidades que a casa está dando (só o dono)
  const [cortesiaAberta, setCortesiaAberta] = useState(false);
  const [selCortesia, setSelCortesia] = useState({});
  // O painel novo pode chegar antes de o servidor reiniciar (ele só reinicia
  // depois do fechamento) e o servidor velho recusaria a venda com cortesia
  // ou com troco em dinheiro no cartão. Pergunta toda vez que a tela de fechar abre.
  const recursosServidor = useRecursosServidor(telaSalaoGlobal === "fechar" && isDono);
  const servidorTemCortesia = recursosServidor.includes("cortesia");
  const servidorTemDevolvido = recursosServidor.includes("dinheiroDevolvido");
  // Troco em dinheiro de quem passa a mais no cartão/Pix (pedido da dona, 11/12/2026)
  const [devolverDin, setDevolverDin] = useState("");
  // Sair da tela de fechar sem pagar volta tudo ao padrao (so a comanda
  // ativa, sem selecao). Antes o "mesa inteira" ficava marcado.
  useEffect(() => {
    if (telaSalaoGlobal !== "fechar") { setFecharTudo(false); setParcialAtivo(false); setSelParcial({}); setCortesiaAberta(false); setSelCortesia({}); }
  }, [telaSalaoGlobal]);
  const [selSC, setSelSC] = useState(0); // índice da sub-comanda ativa
  const fechandoRef = useRef(false); // trava contra duplo clique em fechar mesa/comanda
  const [toastSalao, setToastSalao] = useState(null);

  const cardapio = (cardapioExterno && cardapioExterno.length > 0)
    ? cardapioExterno.filter(i=>i.ativo!==false).map(i=>({...i,cat:i.categoria||i.cat}))
    : CARDAPIO_SALAO;

  function msgSalao(txt,cor="#10b981"){setToastSalao({txt,cor,ts:Date.now()});setTimeout(()=>setToastSalao(null),4000);}
  const mesaRaw = mesas.find(m=>m.id===sel);
  const mesa = mesaRaw ? migrarMesa(mesaRaw) : null;
  // Toda edicao de mesa passa por aqui. Avisar o sync e o que separa
  // "o usuario mudou" de "meu cache esta velho".
  function upd(m){ onMesaEditada?.(m.id); setMesas(p=>p.map(x=>x.id===m.id?m:x)); }

  // Depois de uma venda: a mesa que o servidor devolveu manda (ele tirou so o
  // que foi pago, sobre a versao mais nova). Servidor antigo nao devolve nada;
  // ai o painel grava a previa como antes.
  function aplicarMesaPaga(mesaServidor, previa) {
    if (mesaServidor?.dados && onMesaAtualizada) {
      onMesaAtualizada(mesa.id, mesaServidor.versao, mesaServidor.dados);
      const final = migrarMesa(mesaServidor.dados);
      const aMais = parseFloat((totMesaCompleta(final) - totMesaCompleta(previa)).toFixed(2));
      if (aMais > 0) setTimeout(() => msgSalao(`ℹ️ ${fmtR(aMais)} lançados na mesa durante o pagamento continuam em aberto`, "#0e7490"), 4200);
      return final;
    }
    upd(previa);
    return previa;
  }
  const temItens = (m) => (m?.subComandas || []).some(s => (s.itens || []).length || (s.rodadas || []).length);

  // Troca de mesa confirmada na tela: o servidor muda as duas mesas e o
  // painel vai direto para a mesa nova.
  async function trocarDeMesa(destinoId, scIds, avisar) {
    const origem = mesa;
    const d = await onTransferirMesa(origem.id, destinoId, scIds);
    if (avisar) {
      const ticket = {
        mesa: destinoId, label: "", garcom: garcomLogado?.nome || origem.garcom || "—",
        cliente: (d.movidas || []).map(m => m.cliente).filter(Boolean).join(", "),
        itens: [], hora: new Date().toISOString(), aviso: "TROCA DE MESA",
        obs: `Pedidos da ${nomeDaMesa(origem)} agora sao da MESA ${destinoId}`,
      };
      imprimirOuEnfileirar("cozinha", ticket).catch(e => avisarSemTermica(e.message));
    }
    const novo = migrarMesa(d.destino.dados);
    const idx = novo.subComandas.findIndex(x => x.label === d.movidas?.[0]?.para);
    setSel(destinoId); setSelSC(Math.max(0, idx)); setTelaSalao("comanda");
    const soAlgumas = scIds.length > 0 && scIds.length < (origem.subComandas || []).length;
    msgSalao(soAlgumas
      ? `🔀 ${(d.movidas || []).map(m => m.cliente || m.de).join(", ")} → mesa ${destinoId}`
      : d.juntou ? `🔀 ${nomeDaMesa(origem)} juntou com a mesa ${destinoId}` : `🔀 ${nomeDaMesa(origem)} → mesa ${destinoId}`);
  }

  // Sub-comanda ativa (com segurança para índice fora do range)
  const scIdx = Math.min(selSC, (mesa?.subComandas?.length||1)-1);
  const sc = mesa?.subComandas?.[scIdx] || initSubComanda(1);

  // Atualiza apenas a sub-comanda ativa

  function addItem(item, variacao){
    // Variação tem preço próprio e vira nome próprio na comanda e na cozinha
    // nomeBase preserva o nome do cardápio: o backend liga estoque e dados
    // fiscais por ele, já que o nome exibido ganha o sufixo da variação
    const base = variacao
      ? { ...item, nome: `${item.nome} (${variacao.nome})`, nomeBase: item.nome, variacao: variacao.nome,
          // Cadastro do item nao precisa viajar na mesa (ela vai e volta do
          // servidor a cada edicao); o que importa e nome, preco e o espeto.
          variacoes: undefined, montarCom: undefined, montarRotulo: undefined,
          // Lanche montado: guarda o espeto para dar baixa no estoque dele tambem
          ...(variacao.espeto ? { espeto: variacao.espeto } : {}) }
      : item;
    const precoAgora = variacao ? Number(variacao.preco) || 0 : precoItem(item);
    const chave = chaveLinha(base);
    const existe=sc.itens.find(i=>chaveLinha(i)===chave);
    const itens=existe
      // Sempre atualiza o preço para o atual (o cadastro pode ter mudado com a mesa aberta)
      ? sc.itens.map(i=>chaveLinha(i)===chave?{...i,qty:(i.qty||1)+1,preco:precoAgora}:i)
      : [...sc.itens,{...base,preco:precoAgora,qty:1}];
    const nomeGarcom = mesa.garcom || (garcomLogado?.nome) || "";
    const novaAbertura = mesa.abertura||new Date().toISOString();
    const novoStatus = mesa.status==="livre"?"ocupada":mesa.status;
    upd({...mesa, garcom:nomeGarcom, status:novoStatus, abertura:novaAbertura,
         subComandas: mesa.subComandas.map((s,i)=>i===scIdx?{...s,itens}:s)});
  }
  // Lanche fechado: uma base + os espetos escolhidos, num item so.
  function addLanche(item, escolha, opcoes){
    const partes = Object.entries(escolha).filter(([,q])=>q>0);
    if (!partes.length) return;
    const precoEspeto = (nome) => Number(opcoes.find(o=>o.nome===nome)?.precoEspeto) || 0;
    const total = parseFloat((precoItem(item) + partes.reduce((s,[nome,q])=>s+q*precoEspeto(nome),0)).toFixed(2));
    const rotulo = partes.map(([nome,q])=>q>1?`${q}x ${nome}`:nome).join(" + ");
    // espetos expandido: e por ele que o estoque baixa cada espeto usado
    const espetos = partes.flatMap(([nome,q])=>Array(q).fill(nome));
    const novo = {
      ...item, nome: `${item.nome} (${rotulo})`, nomeBase: item.nome, variacao: rotulo,
      preco: total, qty: 1, espetos,
      variacoes: undefined, montarCom: undefined, montarRotulo: undefined,
    };
    const chave = chaveLinha(novo);
    const existe = sc.itens.find(i=>chaveLinha(i)===chave);
    const itens = existe
      ? sc.itens.map(i=>chaveLinha(i)===chave?{...i,qty:(i.qty||1)+1,preco:total}:i)
      : [...sc.itens, novo];
    upd({...mesa,
      garcom: mesa.garcom || (garcomLogado?.nome) || "",
      status: mesa.status==="livre"?"ocupada":mesa.status,
      abertura: mesa.abertura||new Date().toISOString(),
      subComandas: mesa.subComandas.map((s,i)=>i===scIdx?{...s,itens}:s)});
    setMontagem({}); setVarAberta(null);
    msgSalao(`🥪 ${rotulo} no lanche — ${fmtR(total)}`);
  }

  // Observação de um item ("sem salada"). Com mais de uma unidade na linha,
  // vale para 1 (separa a linha) ou para todas. Linhas iguais com a mesma
  // observação se juntam.
  const [notaAberta, setNotaAberta] = useState(null);   // { chave, texto }
  function abrirNota(it) { setNotaAberta(n => n?.chave === chaveLinha(it) ? null : { chave: chaveLinha(it), texto: it.nota || "" }); }
  function salvarNota(it, quantas, textoForcado) {
    const texto = String(textoForcado !== undefined ? textoForcado : (notaAberta?.texto || "")).trim().slice(0, 80);
    const qtd = it.qty || 1;
    const n = Math.min(Math.max(1, quantas), qtd);
    const alvo = chaveLinha(it);
    const novaLinha = { ...it, qty: n, nota: texto || undefined };
    let itens = [];
    for (const x of sc.itens) {
      if (chaveLinha(x) !== alvo) { itens.push(x); continue; }
      if (qtd - n > 0) itens.push({ ...x, qty: qtd - n });
      itens.push(novaLinha);
    }
    // Junta linhas que ficaram iguais (mesmo item e mesma observação)
    itens = itens.reduce((acc, x) => {
      const ex = acc.find(y => chaveLinha(y) === chaveLinha(x));
      if (ex) ex.qty = (ex.qty || 1) + (x.qty || 1); else acc.push({ ...x });
      return acc;
    }, []);
    upd({ ...mesa, subComandas: mesa.subComandas.map((s, i) => i === scIdx ? { ...s, itens } : s) });
    setNotaAberta(null);
  }

  function chgQty(chave,d){
    const itens=sc.itens.map(i=>chaveLinha(i)===chave?{...i,qty:(i.qty||1)+d}:i).filter(i=>i.qty>0);
    const allEmpty = mesa.subComandas.every((s,i)=>i===scIdx?itens.length===0:s.itens.length===0&&(s.rodadas||[]).length===0);
    // Mesa que ficou sem nada volta a "livre" de verdade: sem hora de abertura
    // nem garcom. Antes so o status mudava e o cronometro seguia contando —
    // a mesa 6 apareceu "Livre" com 2h51min no mapa do adm.
    upd({...mesa, ...(allEmpty ? MESA_LIBERADA : {}),
         subComandas: mesa.subComandas.map((s,i)=>i===scIdx?{...s,itens}:s)});
  }

  // Adiciona nova sub-comanda à mesa
  function novaComanda(){
    const novoId = Math.max(...(mesa.subComandas||[]).map(s=>s.id), 0) + 1;
    const novas = [...(mesa.subComandas||[]), initSubComanda(novoId)];
    upd({...mesa, subComandas:novas});
    setSelSC(novas.length-1);
    msgSalao(`✅ Comanda ${novoId} criada!`);
  }

  // Imprime ticket de cozinha SEM VALORES
  async function imprimirCozinha(rodada, mesaId, scLabel, opcoes = {}){
    const agora = new Date();
    const reimpressao = !!opcoes.reimpressao;
    const nomeGarcom = garcomLogado?.nome || mesa.garcom || "—";

    const ticket = {
      mesa: mesaId,
      label: scLabel,
      garcom: nomeGarcom,
      cliente: sc.cliente,
      itens: rodada.itens,
      hora: rodada.hora,
      // A observacao da mesa ("sem cebola", "bem passado") nao chegava na
      // cozinha: ficava so na tela. Vai em todo ticket desta mesa.
      obs: (mesa.obs || "").trim(),
      reimpressao,
    };

    // 1) Termica deste aparelho; 2) fila da estacao do caixa
    try {
      const r = await imprimirOuEnfileirar("cozinha", ticket);
      avisarImpressao(r, reimpressao ? "🖨️ Pedido reimpresso" : "");
      return;
    } catch (e) {
      console.warn("Falha ao imprimir:", e.message);
      avisarSemTermica(e.message);
    }

    // 3) Fallback: janela do navegador
    const win = abrirJanelaImpressao('width=360,height=520');
    if (!win) return;
    win.document.write(`<!DOCTYPE html><html>
<head><title>Cozinha — Mesa ${mesaId}</title>
<style>
  body{font-family:'Courier New',monospace;padding:16px;max-width:290px;margin:0 auto}
  h2{text-align:center;font-size:16px;margin:0 0 2px}
  .sub{text-align:center;font-size:11px;color:#555;margin-bottom:12px;text-transform:uppercase;letter-spacing:1px}
  hr{border:none;border-top:2px dashed #000;margin:8px 0}
  .info{font-size:12px;margin-bottom:8px;line-height:1.6}
  .item{display:flex;gap:6px;font-size:15px;font-weight:700;padding:5px 0;border-bottom:1px dashed #ccc}
  .qty{font-size:18px;font-weight:900;min-width:28px}
  .rodape{text-align:center;font-size:11px;color:#888;margin-top:14px}
  .obs{border:2px solid #000;padding:6px 8px;margin:8px 0;font-size:14px;font-weight:700}
  @media print{button{display:none}}
</style>
</head>
<body>
  <h2>👑 Império dos Espetos</h2>
  <div class="sub">🔥 Pedido — Cozinha / Churrasqueira</div>
  ${reimpressao ? '<div class="obs" style="text-align:center">REIMPRESSÃO</div>' : ""}
  <hr>
  <div class="info">
    Mesa: <strong>${mesaId}</strong>${scLabel !== "Comanda 1" ? ` &nbsp;|&nbsp; ${scLabel}` : ""}<br>
    ${sc.cliente ? `Cliente: <strong>${sc.cliente}</strong><br>` : ""}Garçom: <strong>${nomeGarcom}</strong><br>
    Data: <strong>${agora.toLocaleDateString('pt-BR')}</strong><br>
    Horário: <strong>${agora.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}</strong>
  </div>
  <hr>
  ${rodada.itens.map(it=>`
    <div class="item"><span class="qty">${it.qty||1}x</span><span>${it.nome}${it.nota ? `<br><span style="font-size:14px;font-weight:900">&gt;&gt; ${it.nota}</span>` : ""}</span></div>
  `).join('')}
  ${ticket.obs ? `<div class="obs">⚠️ OBS: ${ticket.obs}</div>` : ""}
  <div class="rodape">— Fim do pedido —</div>
  <br><button onclick="window.print()" style="width:100%;padding:10px;font-size:14px;cursor:pointer">🖨️ Imprimir</button>
</body></html>`);
    win.document.close();
    setTimeout(()=>win.print(),400);
  }

  // Rodada que estava "so na conta" e agora precisa ir para a churrasqueira
  async function mandarRodadaCozinha(rodada, ri) {
    const atual = mesa.subComandas[scIdx];
    upd({...mesa, subComandas: mesa.subComandas.map((s,i)=>i===scIdx
      ? {...s, rodadas: (s.rodadas||[]).map((r,j)=> j===ri ? { ...r, semCozinha: false, enviadoEm: new Date().toISOString() } : r)}
      : s)});
    msgSalao(`🔥 ${atual?.cliente || atual?.label || "Comanda"}: pedido enviado à cozinha!`);
    await imprimirCozinha({ ...rodada, semCozinha: false }, mesa.id, sc.label);
  }

  // Mesa "Funcionários": em vez de venda, registra como consumo da equipe.
  // Sai do estoque e some da mesa, mas não entra no caixa nem no faturamento.
  // Uma comanda = uma pessoa (o nome da comanda vai no registro).
  async function registrarConsumoEquipe(indices) {
    if (fechandoRef.current) return;
    const alvos = indices.map(i => ({ i, sc: mesa.subComandas[i] })).filter(a => a.sc && ((a.sc.itens || []).length || (a.sc.rodadas || []).length));
    if (!alvos.length) return;
    // Junta por item E observação (chaveLinha): por chaveItem a nota do item
    // ("sem cebola") se perdia ao registrar (queixa da dona, 21/10/2026)
    const juntar = (sc) => [...(sc.rodadas||[]).flatMap(r=>r.itens), ...(sc.itens||[])].reduce((acc,it)=>{
      const ex=acc.find(x=>chaveLinha(x)===chaveLinha(it)); if(ex) ex.qty+=(it.qty||1); else acc.push({...it,qty:it.qty||1}); return acc;
    }, []);
    const resumo = alvos.map(a => `${a.sc.cliente || a.sc.label}: ${juntar(a.sc).reduce((q,it)=>q+(it.qty||1),0)} itens`).join("\n");
    if (!window.confirm(`Registrar como consumo da equipe?\n\n${resumo}\n\nSai do estoque e NÃO entra no caixa nem no faturamento.`)) return;
    fechandoRef.current = true;
    let mesaAtual = mesa, mesaServidor = null, feitos = 0;
    for (const { sc } of alvos) {
      try {
        const res = await authFetch(BACKEND_URL + "/consumo-interno", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mesa: mesa.id, subComanda: sc.label, pessoa: sc.cliente || "", itens: juntar(sc), observacao: (mesa.obs || "").trim(),
            liberarMesa: { mesaId: mesa.id, modo: "comanda", scIds: [sc.id] }, rodadasPagas: idsDasRodadas([sc]) }) });
        if (!res.ok) { const err = await res.json().catch(()=>({})); msgSalao(`❌ Não foi possível registrar ${sc.cliente || sc.label}: ${err.erro || res.status}`, "#ef4444"); break; }
        const salvo = await res.json();
        mesaServidor = salvo.mesaAtualizada || mesaServidor;
        mesaAtual = { ...mesaAtual, subComandas: mesaAtual.subComandas.filter(x => x.id !== sc.id) };
        feitos++;
      } catch { msgSalao("❌ Sem conexão com o servidor. Nada mais foi registrado.", "#ef4444"); break; }
    }
    if (feitos) {
      const previa = mesaAtual.subComandas.length ? { ...mesaAtual, solicitadoPor: null, solicitadoEm: null } : mesaZerada(mesa);
      const final = aplicarMesaPaga(mesaServidor, previa);
      if (!temItens(final)) { setSel(null); setTelaSalao("mapa"); }
      else { setSelSC(0); setTelaSalao("comanda"); }
      msgSalao(`👥 Consumo da equipe registrado (${feitos} ${feitos === 1 ? "comanda" : "comandas"}). Saiu do estoque, fora do caixa.`, "#0e7490");
    }
    fechandoRef.current = false;
  }

  async function fecharComanda(idxSC, pagamentos, descInfo, gorjInfo, cortMapa, devolvido = 0){
    // Duplo clique no botao criava DUAS vendas no banco
    if (fechandoRef.current) return;
    fechandoRef.current = true;
    const scFechando = mesa.subComandas[idxSC];
    const todosItens = marcarCortesia([...(scFechando.rodadas||[]).flatMap(r=>r.itens), ...scFechando.itens].reduce((acc,it)=>{
      const ex=acc.find(i=>chaveItem(i)===chaveItem(it)); if(ex) ex.qty+=(it.qty||1); else acc.push({...it,qty:it.qty||1}); return acc;
    }, []), cortMapa);
    const subtotalSC = totMesa(scFechando.itens) + (scFechando.rodadas||[]).reduce((s,r)=>s+totMesa(r.itens),0);
    const cortesiaSC = valorCortesia(todosItens);
    const descontoSC = Math.min(Math.max(0, Number(descInfo?.valor) || 0), Math.max(0, subtotalSC - cortesiaSC));
    const totalSC = Math.max(0, parseFloat((subtotalSC - cortesiaSC - descontoSC).toFixed(2)));
    const gorjetaSC = Math.min(Math.max(0, Number(gorjInfo?.valor) || 0), totalSC);
    const registro = {
      id: Date.now(),
      mesa: mesa.id,
      cliente: scFechando.cliente || "—",
      garcom: garcomLogado?.nome || mesa.garcom || "—",
      garcomId: garcomLogado?.id || null,
      subComanda: scFechando.label,
      itens: todosItens,
      subtotal: subtotalSC,
      cortesia: cortesiaSC,
      desconto: descontoSC,
      descontoTipo: descontoSC > 0 ? (descInfo?.tipo || "") : "",
      descontoInfo: descontoSC > 0 ? (descInfo?.texto || "") : "",
      total: totalSC,
      gorjeta: gorjetaSC,
      gorjetaTipo: gorjetaSC > 0 ? (gorjInfo?.tipo || "") : "",
      gorjetaInfo: gorjetaSC > 0 ? (gorjInfo?.texto || "") : "",
      ...pagamentoDoRegistro(pagamentos, totalSC + gorjetaSC + devolvido, cortesiaSC),
      ...infoTroco(pagamentos),
      dinheiroDevolvido: devolvido,
      abertura: scFechando.abertura||mesa.abertura,
      fechamento: new Date().toISOString(),
    };
    // Antes: erro no POST era só console.warn e a mesa era liberada mesmo assim.
    // A venda existia no painel e NAO no banco -> divergia do fechamento do dia.
    let mesaServidor = null;
    try {
      const res = await authFetch(BACKEND_URL+"/vendas-salao",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({ ...registro, liberarMesa: { mesaId: mesa.id, modo: "comanda", scIds: [scFechando.id] }, rodadasPagas: idsDasRodadas([scFechando]) })});
      if (!res.ok) {
        const err = await res.json().catch(()=>({}));
        msgSalao(`❌ Nao foi possivel registrar a venda: ${err.erro || res.status}`, "#ef4444");
        fechandoRef.current = false;
        return;
      }
      const salvo = await res.json();
      registro._id = salvo._id;
      mesaServidor = salvo.mesaAtualizada || null;
    } catch(e){
      console.error("Falha ao salvar venda:", e);
      msgSalao("❌ Sem conexao com o servidor. A mesa NAO foi fechada.", "#ef4444");
      fechandoRef.current = false;
      return;
    }
    if(setHistoricoSalao) setHistoricoSalao(h=>[...h,registro]);
    setFaturado(f=>f+totalSC);

    // Comprovante: sai na impressora deste aparelho ou na do caixa. Fica
    // guardado para reimprimir pelo botao do mapa, se precisarem conferir.
    setUltimaVenda(registro);
    imprimirComprovante(registro, false);

    limparPagamento();

    // Remove a comanda fechada (previa; a versao do servidor prevalece)
    const novasSCs = mesa.subComandas.filter((_,i)=>i!==idxSC);
    const novoStatus = novasSCs.length===0||novasSCs.every(s=>s.itens.length===0&&(s.rodadas||[]).length===0)?"livre":"ocupada";
    const previa = novasSCs.length===0
      ? mesaZerada(mesa)
      : {...mesa, subComandas:novasSCs, status:novoStatus, solicitadoPor:null, solicitadoEm:null,
         ...(novoStatus==="livre" ? MESA_LIBERADA : {})};
    const final = aplicarMesaPaga(mesaServidor, previa);
    if (novasSCs.length===0 && !temItens(final)) {
      // Mesa totalmente liberada
      setSel(null); setTelaSalao("mapa");
    } else {
      setSelSC(Math.min(idxSC, Math.max(0, (final.subComandas||[]).length-1)));
      setTelaSalao("comanda");
    }
    msgSalao(`✅ ${scFechando.label} fechada! ${fmtR(totalSC)}${cortesiaSC > 0 ? ` · 🎁 ${fmtR(cortesiaSC)} de cortesia` : ""}${textoTroco(pagamentos)}${textoDevolvido(devolvido)}`);
    fechandoRef.current = false;
    setDivSalao(1);
  }

  // Registra a venda so dos itens escolhidos e deixa o resto aberto na mesa
  async function fecharParcial({ itensSel, indices, rotulo, pagamentos, descInfo, gorjInfo, devolvido = 0 }) {
    if (fechandoRef.current) return;
    fechandoRef.current = true;
    // itensSel já vem com a cortesia marcada pela tela
    const subtotal = parseFloat(totMesa(itensSel).toFixed(2));
    const cortesia = valorCortesia(itensSel);
    const desconto = Math.min(Math.max(0, Number(descInfo?.valor) || 0), Math.max(0, subtotal - cortesia));
    const total = Math.max(0, parseFloat((subtotal - cortesia - desconto).toFixed(2)));
    const gorjeta = Math.min(Math.max(0, Number(gorjInfo?.valor) || 0), total);
    const registro = {
      id: Date.now(), mesa: mesa.id,
      subComanda: rotulo + " (parcial)", parcial: true,
      cliente: indices.map(i => mesa.subComandas[i]?.cliente).filter(Boolean).join(", ") || "—",
      garcom: garcomLogado?.nome || mesa.garcom || "—", garcomId: garcomLogado?.id || null,
      itens: itensSel,
      subtotal, cortesia, desconto,
      descontoTipo: desconto > 0 ? (descInfo?.tipo || "") : "",
      descontoInfo: desconto > 0 ? (descInfo?.texto || "") : "",
      total, gorjeta,
      gorjetaTipo: gorjeta > 0 ? (gorjInfo?.tipo || "") : "",
      gorjetaInfo: gorjeta > 0 ? (gorjInfo?.texto || "") : "",
      ...pagamentoDoRegistro(pagamentos, total + gorjeta + devolvido, cortesia),
      ...infoTroco(pagamentos),
      dinheiroDevolvido: devolvido,
      abertura: mesa.abertura, fechamento: new Date().toISOString(),
    };
    let mesaServidor = null;
    try {
      const res = await authFetch(BACKEND_URL + "/vendas-salao", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...registro, liberarMesa: { mesaId: mesa.id, modo: "parcial", scIds: indices.map(i => mesa.subComandas[i]?.id).filter(v => v != null) } }) });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        msgSalao(`❌ Nao foi possivel registrar o pagamento: ${err.erro || res.status}`, "#ef4444");
        fechandoRef.current = false;
        return;
      }
      const salvo = await res.json();
      registro._id = salvo._id;
      mesaServidor = salvo.mesaAtualizada || null;
    } catch (e) {
      msgSalao("❌ Sem conexao com o servidor. Nada foi pago.", "#ef4444");
      fechandoRef.current = false;
      return;
    }
    if (setHistoricoSalao) setHistoricoSalao(h => [...h, registro]);
    setFaturado(f => f + total);

    // So depois da venda gravada a mesa perde os itens pagos
    const novaMesa = aplicarMesaPaga(mesaServidor, removerItensPagos(mesa, indices, itensSel));
    setUltimaVenda(registro);
    imprimirComprovante(registro, false);
    limparPagamento();
    msgSalao(`✅ Pago ${fmtR(total)}${cortesia > 0 ? ` (🎁 ${fmtR(cortesia)} de cortesia)` : ""}${textoDevolvido(devolvido)}. Continua aberto na mesa: ${fmtR(totMesaCompleta(novaMesa))}`);
    setTelaSalao("comanda");
    fechandoRef.current = false;
    setDivSalao(1);
  }

  async function fecharMesa(pagamentos, descInfo, gorjInfo, cortMapa, devolvido = 0){
    if (fechandoRef.current) return; // evita venda duplicada por duplo clique
    fechandoRef.current = true;
    // Fecha todas as comandas de uma vez
    const todosItens = marcarCortesia((mesa.subComandas||[]).flatMap(sc=>[...(sc.rodadas||[]).flatMap(r=>r.itens),...sc.itens])
      .reduce((acc,it)=>{const ex=acc.find(i=>chaveItem(i)===chaveItem(it));if(ex)ex.qty+=(it.qty||1);else acc.push({...it,qty:it.qty||1});return acc;},[]), cortMapa);
    const subtotalMesa = totMesaCompleta(mesa);
    const cortesiaMesa = valorCortesia(todosItens);
    const descontoMesa = Math.min(Math.max(0, Number(descInfo?.valor) || 0), Math.max(0, subtotalMesa - cortesiaMesa));
    const totalMesa = Math.max(0, parseFloat((subtotalMesa - cortesiaMesa - descontoMesa).toFixed(2)));
    const gorjetaMesa = Math.min(Math.max(0, Number(gorjInfo?.valor) || 0), totalMesa);
    const registro = {
      id: Date.now(), mesa: mesa.id,
      cliente: (mesa.subComandas||[]).map(s=>s.cliente).filter(Boolean).join(", ")||"—",
      garcom: garcomLogado?.nome||mesa.garcom||"—", garcomId:garcomLogado?.id||null,
      itens:todosItens,
      subtotal: subtotalMesa,
      cortesia: cortesiaMesa,
      desconto: descontoMesa,
      descontoTipo: descontoMesa > 0 ? (descInfo?.tipo || "") : "",
      descontoInfo: descontoMesa > 0 ? (descInfo?.texto || "") : "",
      total: totalMesa,
      gorjeta: gorjetaMesa,
      gorjetaTipo: gorjetaMesa > 0 ? (gorjInfo?.tipo || "") : "",
      gorjetaInfo: gorjetaMesa > 0 ? (gorjInfo?.texto || "") : "",
      ...pagamentoDoRegistro(pagamentos, totalMesa + gorjetaMesa + devolvido, cortesiaMesa),
      ...infoTroco(pagamentos),
      dinheiroDevolvido: devolvido,
      abertura:mesa.abertura, fechamento:new Date().toISOString(),
    };
    let mesaServidor = null;
    try {
      const res = await authFetch(BACKEND_URL+"/vendas-salao",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({ ...registro, liberarMesa: { mesaId: mesa.id, modo: "mesa" }, rodadasPagas: idsDasRodadas(mesa.subComandas) })});
      if (!res.ok) {
        const err = await res.json().catch(()=>({}));
        msgSalao(`❌ Nao foi possivel registrar a venda: ${err.erro || res.status}`, "#ef4444");
        fechandoRef.current = false;
        return;
      }
      const salvo = await res.json();
      registro._id = salvo._id;
      mesaServidor = salvo.mesaAtualizada || null;
    } catch(e) {
      console.error("Falha ao salvar venda:", e);
      msgSalao("❌ Sem conexao com o servidor. A mesa NAO foi fechada.", "#ef4444");
      fechandoRef.current = false;
      return;
    }
    if(setHistoricoSalao) setHistoricoSalao(h=>[...h,registro]);
    setFaturado(f=>f+totalMesa);

    // Comprovante: sai na impressora deste aparelho ou na do caixa. Fica
    // guardado para reimprimir pelo botao do mapa, se precisarem conferir.
    setUltimaVenda(registro);
    imprimirComprovante(registro, false);

    msgSalao(`✅ Mesa ${mesa.id} fechada! ${fmtR(totalMesa)} — ${registro.pagamentoTexto}${cortesiaMesa > 0 && totalMesa > 0 ? ` · 🎁 ${fmtR(cortesiaMesa)} de cortesia` : ""}${textoTroco(pagamentos)}${textoDevolvido(devolvido)}`);
    aplicarMesaPaga(mesaServidor, mesaZerada(mesa));
    limparPagamento();
    setSel(null); setTelaSalao("mapa"); setDivSalao(1); setSelSC(0);
    fechandoRef.current = false;
  }

  const totalAcumulado = totMesaCompleta(mesa||{subComandas:[]});
  const totalSCAtual = sc ? totMesa(sc.itens)+(sc.rodadas||[]).reduce((s,r)=>s+totMesa(r.itens),0) : 0;

  const fat = faturado + mesas.reduce((s,m)=>s+totMesaVenda(m),0);
  const ocup = mesas.filter(m=>m.status!=="livre").length;
  const alertas = mesas.filter(m=>m.status==="chamando"||m.status==="conta");
  const catIcons = {"todos":"📋","Tradicionais":"🍢","Especiais":"⭐","Doces":"🍫","Acompanhamentos":"🥗","Água":"💧","Suco":"🥤","Refrigerantes":"🥫","Cervejas":"🍺","Energético":"⚡"};

  const H2 = {background:"linear-gradient(135deg,#6b1c0e,#8b2510)",color:"#fff",padding:"12px 16px"};
  const BK2 = {background:"rgba(255,255,255,0.2)",border:"none",color:"#fff",borderRadius:8,padding:"5px 10px",fontWeight:700,fontSize:13,cursor:"pointer"};
  const BP2 = (bg,flex=false)=>({background:bg,color:"#fff",border:"none",borderRadius:12,padding:"12px 0",fontWeight:800,fontSize:14,cursor:"pointer",...(flex?{flex:1}:{width:"100%"})});
  const card2 = {background:"#fff",borderRadius:14,padding:"14px",boxShadow:"0 2px 10px rgba(0,0,0,0.07)",marginBottom:10};


  // TELA ADICIONAR
  if(telaSalao==="adicionar") {
    const espetoCats = CATEGORIAS_ESPETO;
    // "Todos" e "Espetos" ficam presos na frente; o resto em ordem alfabetica
    const catsComEspetos = ["todos","Espetos",
      ...ordenarCategorias(cardapio.map(i=>i.cat||i.categoria).filter(c=>!espetoCats.includes(c))).filter(c=>c!=="todos")];
    const catIconsExt = {...catIcons, "Espetos":"🍢"};
    const filtrarCardapio = (item) => {
      if(catFiltro==="todos") return true;
      if(catFiltro==="Espetos") return espetoCats.includes(item.cat||item.categoria);
      return (item.cat||item.categoria)===catFiltro;
    };
    return (
    <div style={{background:T.cream,minHeight:"100%"}}>
      {toastSalao&&<div style={{position:"fixed",top:20,left:"50%",transform:"translateX(-50%)",background:toastSalao.cor,color:"#fff",borderRadius:16,padding:"14px 28px",fontWeight:700,fontSize:15,zIndex:9999,boxShadow:"0 8px 32px rgba(0,0,0,0.3)",minWidth:200,textAlign:"center",animation:"slideDown 0.3s ease"}}>{toastSalao.txt}</div>}
      <div style={H2}>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <button style={BK2} onClick={()=>setTelaSalao("comanda")}>← Voltar</button>
          <div style={{fontWeight:800,fontSize:15,flex:1}}>{mesa.nome || `Mesa ${mesa.id}`} — {rotuloComanda(sc)}</div>
          <div style={{fontWeight:800,color:"#f0c040"}}>{fmtR(totMesa(sc.itens))}</div>
        </div>
      </div>
      <div style={{display:"flex",gap:5,flexWrap:"wrap",padding:"10px 14px",background:"#fff",borderBottom:"1px solid #eee",alignItems:"center"}}>
        {catsComEspetos.map(c=>(
          <button key={c} onClick={()=>setCatFiltro(c)} style={{display:"flex",flexDirection:"column",alignItems:"center",gap:2,padding:"6px 8px",borderRadius:10,border:`2px solid ${catFiltro===c?"#7b1a0a":"transparent"}`,background:catFiltro===c?"#fef0ed":"#f8f8f8",cursor:"pointer",minWidth:48}}>
            <span style={{fontSize:16}}>{catIconsExt[c]||"🍽️"}</span>
            <span style={{fontSize:9,fontWeight:catFiltro===c?700:500,color:catFiltro===c?"#7b1a0a":"#666"}}>{c==="todos"?"Todos":c.length>8?c.slice(0,7)+".":c}</span>
          </button>
        ))}
        <button onClick={()=>setTelaSalao("comanda")} style={{marginLeft:"auto",background:"linear-gradient(135deg,#7b1a0a,#c0392b)",color:"#fff",border:"none",borderRadius:10,padding:"8px 14px",fontWeight:700,fontSize:12,cursor:"pointer",whiteSpace:"nowrap",flexShrink:0}}>
          ✅ Comanda {sc.itens.length>0?`(${sc.itens.reduce((s,i)=>s+(i.qty||1),0)})`:""}
        </button>
      </div>
      {/* Grade em vez de lista: no celular dao 2 colunas, no PC 5 ou 6. A dona
          reclamou da distancia entre o nome e o preco (a linha ocupava a tela
          inteira) e do tanto que o garcom rolava para achar o item. */}
      <div style={{padding:"10px 14px 80px",display:"grid",gridTemplateColumns:"repeat(auto-fill, minmax(150px, 1fr))",gap:8,alignItems:"start"}}>
        {ordenarCardapio(cardapio.filter(filtrarCardapio), catsComEspetos, c=>espetoCats.includes(c)?"Espetos":c).map(item=>{
          // Lanche montado: as opcoes sao os espetos do cardapio e o preco e
          // base + espeto, entao ele acompanha sozinho o preco do espeto.
          const montarCom = (Array.isArray(item.montarCom) && item.montarCom.length)
            ? item.montarCom
            : (ehLanche(item) ? categoriasDeEspeto(cardapio, item.cat || item.categoria) : []);
          const opcoesMontar = montarCom.length
            ? cardapio
                .filter(e => e.id !== item.id && montarCom.includes(e.cat || e.categoria))
                .sort(compNome)
                .map(e => ({ nome: e.nome, preco: parseFloat((precoItem(item) + precoItem(e)).toFixed(2)), precoEspeto: precoItem(e), espeto: e.nome, detalhe: `${fmtR(precoItem(item))} + ${fmtR(precoItem(e))}` }))
            : [];
          const variacoes = opcoesMontar.length ? opcoesMontar : (Array.isArray(item.variacoes) ? item.variacoes : []);
          const temVariacao = variacoes.length > 0;
          const precoExibido = precoItem(item);

          // Item com variação: a linha soma todas as carnes lançadas
          const naSimples = sc.itens.find(i=>chaveLinha(i)===chaveLinha(item));
          const qtdTotal = temVariacao
            ? sc.itens.filter(i=>i.id===item.id).reduce((soma,i)=>soma+(i.qty||1),0)
            : (naSimples ? naSimples.qty||1 : 0);
          const aberto = varAberta === item.id;

          const precos = variacoes.map(v=>Number(v.preco)||0);
          // No lanche, a faixa "R$ 12,00 a R$ 24,00" nao dizia nada ao garcom:
          // o que ele precisa saber e que sai a base mais o espeto.
          const faixa = opcoesMontar.length
            ? `${fmtR(precoItem(item))} + espeto`
            : temVariacao
              ? (Math.min(...precos) === Math.max(...precos)
                  ? fmtR(Math.min(...precos))
                  : `${fmtR(Math.min(...precos))} a ${fmtR(Math.max(...precos))}`)
              : null;

          return(
            <div key={item.id} style={{
              background:"#fff",borderRadius:12,padding:"10px 10px 8px",boxShadow:"0 2px 8px rgba(0,0,0,0.06)",
              border:`2px solid ${qtdTotal?"#7b1a0a":"transparent"}`,
              display:"flex",flexDirection:"column",gap:6,
              // Com a escolha de carne aberta, o cartao toma a linha inteira
              ...(temVariacao && aberto ? {gridColumn:"1/-1"} : {}),
            }}>
              <div style={{fontWeight:700,fontSize:13,lineHeight:1.25,color:"#1a1a1a",minHeight:"2.5em",
                display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical",overflow:"hidden"}}>{item.nome}</div>
              <div style={{display:"flex",alignItems:"baseline",justifyContent:"space-between",gap:6,flexWrap:"wrap"}}>
                <span style={{fontSize:12,fontWeight:700,color:"#7b1a0a"}}>{temVariacao ? faixa : fmtR(precoExibido)}</span>
                <EtiquetaEstoque info={estoqueDe(nomesDoEstoque(item))} />
              </div>
              {temVariacao ? (
                <div style={{display:"flex",alignItems:"center",gap:8}}>
                  <span style={{fontWeight:800,fontSize:15,minWidth:18,textAlign:"center"}}>{qtdTotal}</span>
                  <button onClick={()=>aberto?setVarAberta(null):abrirEscolha(item.id)}
                    style={{flex:1,padding:"6px 8px",borderRadius:20,border:"none",background:aberto?"#f0f0f0":"#7b1a0a",color:aberto?"#555":"#fff",fontWeight:700,fontSize:12,cursor:"pointer",whiteSpace:"nowrap"}}>
                    {aberto ? "Fechar" : "Escolher"}
                  </button>
                </div>
              ) : (
                <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:6}}>
                  <button onClick={()=>naSimples&&chgQty(chaveLinha(item),-1)} style={{width:30,height:30,borderRadius:"50%",border:"none",background:naSimples?"#fee2e2":"#f0f0f0",color:naSimples?"#ef4444":"#ccc",fontWeight:800,fontSize:18,cursor:naSimples?"pointer":"default"}}>−</button>
                  <span style={{fontWeight:800,fontSize:16,minWidth:20,textAlign:"center"}}>{qtdTotal}</span>
                  <button onClick={()=>addItem(item)} style={{width:30,height:30,borderRadius:"50%",border:"none",background:"#7b1a0a",color:"#fff",fontWeight:800,fontSize:18,cursor:"pointer"}}>+</button>
                </div>
              )}

              {/* Escolha da carne: as opcoes tambem vao em colunas */}
              {temVariacao && aberto && (
                <div style={{marginTop:4,paddingTop:8,borderTop:"1px dashed #e8e8e8"}}>
                  <div style={{fontSize:11,color:"#888",fontWeight:700,textTransform:"uppercase",marginBottom:6}}>
                    {opcoesMontar.length ? (item.montarRotulo || "Escolha o espetinho") : (item.variacaoRotulo || "Escolha")}
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill, minmax(150px, 1fr))",gap:6}}>
                    {variacoes.map(v=>{
                      // No lanche a conta e local (montagem); na variacao comum
                      // continua sendo a quantidade que ja esta na comanda.
                      const linha = sc.itens.find(i=>i.id===item.id && i.variacao===v.nome);
                      const qtd = opcoesMontar.length ? (montagem[v.nome] || 0) : (linha ? linha.qty||1 : 0);
                      const mais = () => opcoesMontar.length
                        ? setMontagem(p=>({...p,[v.nome]:(p[v.nome]||0)+1}))
                        : addItem(item,v);
                      const menos = () => opcoesMontar.length
                        ? setMontagem(p=>{const n={...p};if(!n[v.nome])return p;n[v.nome]--;if(!n[v.nome])delete n[v.nome];return n;})
                        : (qtd && chgQty(chaveLinha({id:item.id,variacao:v.nome}),-1));
                      return (
                        <div key={v.nome} style={{display:"flex",flexDirection:"column",gap:4,background:qtd?"#fef0ed":"#faf9f8",borderRadius:10,padding:"8px 10px",border:`1.5px solid ${qtd?"#7b1a0a":"transparent"}`}}>
                          <div style={{fontSize:13,fontWeight:qtd?700:500,color:"#333",lineHeight:1.2}}>{v.nome}</div>
                          {/* No lanche, o espeto escolhido também precisa ter */}
                          {opcoesMontar.length > 0 && v.espeto && <EtiquetaEstoque info={estoqueDe(nomesDoEstoque({ nome: v.espeto }))} style={{marginTop:-2}} />}
                          <div style={{fontSize:12,color:"#7b1a0a",fontWeight:700}}>{opcoesMontar.length ? fmtR(Number(v.precoEspeto)||0) : fmtR(Number(v.preco)||0)}</div>
                          {!opcoesMontar.length && v.detalhe && <div style={{fontSize:10,color:"#999",marginTop:-2}}>{v.detalhe}</div>}
                          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:6}}>
                            <button onClick={menos}
                              style={{width:28,height:28,borderRadius:"50%",border:"none",background:qtd?"#fee2e2":"#f0f0f0",color:qtd?"#ef4444":"#ccc",fontWeight:800,fontSize:16,cursor:qtd?"pointer":"default"}}>−</button>
                            <span style={{fontWeight:800,fontSize:15,minWidth:18,textAlign:"center"}}>{qtd}</span>
                            <button onClick={mais}
                              style={{width:28,height:28,borderRadius:"50%",border:"none",background:"#7b1a0a",color:"#fff",fontWeight:800,fontSize:16,cursor:"pointer"}}>+</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Fecha o lanche: a base entra UMA vez, com os espetos escolhidos */}
                  {opcoesMontar.length > 0 && (() => {
                    const escolhidos = Object.entries(montagem).filter(([,q])=>q>0);
                    const qtdEspetos = escolhidos.reduce((s,[,q])=>s+q,0);
                    const somaEspetos = escolhidos.reduce((s,[nome,q])=>{
                      const o = opcoesMontar.find(x=>x.nome===nome);
                      return s + q * (Number(o?.precoEspeto)||0);
                    },0);
                    const totalLanche = parseFloat((precoItem(item) + somaEspetos).toFixed(2));
                    return (
                      <div style={{marginTop:10,paddingTop:10,borderTop:"1px solid #f0f0f0",display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
                        <div style={{flex:1,minWidth:160,fontSize:12,color:"#555",lineHeight:1.5}}>
                          {qtdEspetos === 0
                            ? <>Escolha os espetos deste lanche. A base de <strong>{fmtR(precoItem(item))}</strong> entra uma vez só.</>
                            : <><strong>{fmtR(precoItem(item))}</strong> de base + {qtdEspetos} espeto{qtdEspetos>1?"s":""} = <strong style={{color:"#7b1a0a",fontSize:14}}>{fmtR(totalLanche)}</strong></>}
                        </div>
                        {qtdEspetos>0 && (
                          <button onClick={()=>setMontagem({})} style={{background:"#f0f0f0",color:"#666",border:"none",borderRadius:9,padding:"9px 12px",fontWeight:600,fontSize:12,cursor:"pointer"}}>Limpar</button>
                        )}
                        <button onClick={()=>addLanche(item, montagem, opcoesMontar)} disabled={!qtdEspetos}
                          style={{background:qtdEspetos?"linear-gradient(135deg,#7b1a0a,#c0392b)":"#ddd",color:"#fff",border:"none",borderRadius:9,padding:"10px 14px",fontWeight:800,fontSize:13,cursor:qtdEspetos?"pointer":"not-allowed"}}>
                          ✅ Adicionar lanche{qtdEspetos?` — ${fmtR(totalLanche)}`:""}
                        </button>
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div style={{position:"sticky",bottom:0,padding:"10px 14px",background:"#fff",borderTop:"1px solid #f0f0f0"}}>
        <button onClick={()=>setTelaSalao("comanda")} style={BP2("linear-gradient(135deg,#7b1a0a,#c0392b)")}>✅ Ver comanda{sc.itens.length>0?` — ${fmtR(totMesa(sc.itens))}`:""}</button>
      </div>
    </div>
  );
  }

  // TELA FECHAR
  if(telaSalao==="fechar") {
    // Com varias comandas, o padrao e pagar so a ativa; o caixa pode juntar
    // todas numa conta so quando os clientes decidem dividir de outro jeito.
    const fecharUma = mesa.subComandas.length > 1 && !fecharTudo;
    const indicesEscopo = fecharUma ? [scIdx] : (mesa.subComandas || []).map((_, i) => i);
    const todosItensFechar = juntarItens(indicesEscopo.flatMap(i => {
      const s = mesa.subComandas[i] || {};
      return [...(s.rodadas || []).flatMap(r => r.itens || []), ...(s.itens || [])];
    }));
    // Com a selecao ligada, so entra o que foi marcado
    const itensFechar = parcialAtivo
      ? todosItensFechar.map(it => ({ ...it, qty: Math.min(selParcial[chaveItem(it)] || 0, it.qty) })).filter(it => it.qty > 0)
      : todosItensFechar;
    const pagandoTudo = !parcialAtivo || todosItensFechar.every(it => (selParcial[chaveItem(it)] || 0) >= it.qty);
    const valorEscopo = parseFloat(totMesa(todosItensFechar).toFixed(2));
    const valorSelecionado = parseFloat(totMesa(itensFechar).toFixed(2));
    // Cortesia: só vale para o que está sendo pago agora (limita à quantidade)
    const podeDarCortesia = podeAjustarValor && servidorTemCortesia;
    const itensComCortesia = podeDarCortesia ? marcarCortesia(itensFechar, selCortesia) : itensFechar;
    const cortesiaValor = valorCortesia(itensComCortesia);
    // Ordem do cálculo: itens → cortesia → desconto → comanda → gorjeta → o que o cliente paga
    const subtotalFechar = parcialAtivo ? valorSelecionado : (fecharUma ? totalSCAtual : totalAcumulado);
    const baseDesconto = Math.max(0, parseFloat((subtotalFechar - cortesiaValor).toFixed(2)));
    // Tudo cortesia: nada a cobrar, então nem desconto, nem gorjeta, nem pagamento
    const tudoCortesia = cortesiaValor > 0 && baseDesconto <= 0.005;
    const semValor = { valor: 0, texto: "", erro: null };
    const desc = tudoCortesia ? semValor : calcDesconto(baseDesconto);
    const totalComanda = Math.max(0, parseFloat((baseDesconto - desc.valor).toFixed(2)));   // isto é venda
    const gor = tudoCortesia ? semValor : calcGorjeta(totalComanda);
    const totalFechar = parseFloat((totalComanda + gor.valor).toFixed(2));       // isto é o que entra no caixa
    const descontoInfo = { valor: desc.valor, tipo: desc.valor > 0 ? descModo : "", texto: desc.texto };
    const gorjetaInfo = { valor: gor.valor, tipo: gor.valor > 0 ? gorjModo : "", texto: gor.texto };
    // Troco em dinheiro: o cliente passa a mais no cartão/Pix e leva a diferença
    // da gaveta. Só com cartão/Pix (numa forma só, dinheiro não tem isso).
    const mostraDevolver = podeAjustarValor && servidorTemDevolvido && !tudoCortesia && (pagDividido || pagSalao !== "dinheiro");
    const devolvido = mostraDevolver ? parseMoedaGlobal(devolverDin) : 0;
    const valorPassar = parseFloat((totalFechar + devolvido).toFixed(2));   // o que entra no cartão/Pix/dinheiro
    const pagInfo = tudoCortesia ? { pagamentos: [], falta: 0 } : montarPagamentos(valorPassar);
    const eletronico = parseFloat(pagInfo.pagamentos.filter(p => p.tipo !== "dinheiro").reduce((s, p) => s + p.valor, 0).toFixed(2));
    const devolvidoErro = devolvido <= 0 ? null
      : devolvido > 1000 ? "Troco em dinheiro acima de R$ 1.000,00. Confira o valor."
      : eletronico + 0.005 < devolvido ? "O troco em dinheiro só sai do que for passado no cartão ou no Pix."
      : null;
    const pagOk = tudoCortesia || !pagDividido || (pagInfo.pagamentos.length > 0 && Math.abs(pagInfo.falta) <= 0.02);
    const pagTexto = tudoCortesia ? "Cortesia" : descrevePagamento(pagInfo.pagamentos, pagSalao);
    const trocoInfo = calcTroco(pagInfo.pagamentos);
    // O troco e uma conta de apoio, nao parte do pagamento: nao entra aqui.
    // Travava a venda quando o operador digitava "5" e a mascara fazia
    // R$ 0,05 — com pix + dinheiro o painel dizia "fecha certo" e mesmo
    // assim o botao ficava cinza.
    const podeConfirmar = tudoCortesia || (pagOk && !desc.erro && !gor.erro && !devolvidoErro && totalComanda > 0);
    const qtdItensCortesia = itensComCortesia.reduce((s, it) => s + qtdCortesia(it), 0);
    return (
    <div style={{background:T.cream,minHeight:"100%"}}>
      <div style={H2}>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <button style={BK2} onClick={()=>setTelaSalao("comanda")}>← Voltar</button>
          <div style={{fontWeight:800,fontSize:15}}>{mesa.nome || `Mesa ${mesa.id}`}{fecharUma?` — ${rotuloComanda(sc)}`:""} — Fechar</div>
        </div>
      </div>
      <div style={{padding:"14px",display:"flex",flexDirection:"column",gap:10}}>
        {/* Varias comandas: escolher se paga so esta ou a mesa inteira */}
        {mesa.subComandas.length>1&&(
          <div style={{background:"#ede9fe",borderRadius:12,padding:"10px 12px"}}>
            <div style={{fontSize:11,fontWeight:800,color:"#7c3aed",textTransform:"uppercase",marginBottom:8}}>📋 O que vai ser pago agora</div>
            <div style={{display:"flex",gap:8}}>
              {[[false, rotuloComanda(sc), totalSCAtual], [true, `Mesa inteira (${mesa.subComandas.length} comandas)`, totalAcumulado]].map(([tudo, rotulo, valor])=>{
                const ativo = tudo === fecharTudo;
                return (
                  <button key={String(tudo)} onClick={()=>setFecharTudo(tudo)} style={{
                    flex:1, padding:"9px 8px", borderRadius:10, cursor:"pointer", textAlign:"center",
                    border:`2px solid ${ativo?"#7c3aed":"#ddd6fe"}`, background: ativo?"#7c3aed":"#fff",
                    color: ativo?"#fff":"#6d28d9", fontFamily:"'DM Sans',sans-serif",
                  }}>
                    <div style={{fontWeight:800,fontSize:12,lineHeight:1.2}}>{rotulo}</div>
                    <div style={{fontWeight:700,fontSize:13,marginTop:3,opacity:ativo?1:0.75}}>{fmtR(valor)}</div>
                  </button>
                );
              })}
            </div>
            {fecharTudo && (
              <div style={{marginTop:8,fontSize:11,color:"#6d28d9",lineHeight:1.4}}>
                As {mesa.subComandas.length} comandas viram uma conta só. Em <strong>Pagamento</strong>, use
                "Dividir formas" para lançar quanto cada pessoa pagou — os valores não precisam ser iguais.
              </div>
            )}
          </div>
        )}
        <div style={card2}>
          <div style={{fontWeight:700,fontSize:12,color:"#888",textTransform:"uppercase",marginBottom:8}}>🧾 Resumo</div>
          {/* Botao a esquerda e itens mais abaixo dele: o notebook do caixa tem
              uma linha de pixels queimada que caia em cima do primeiro item. */}
          <div style={{display:"flex",justifyContent:"flex-start",marginBottom:28}}>
            {/* Cliente que paga so parte: escolhe os itens dele */}
            <button onClick={()=>{ setParcialAtivo(a=>!a); setSelParcial({}); }}
              style={{background:parcialAtivo?"#0e7490":"#ecfeff",color:parcialAtivo?"#fff":"#0e7490",border:`1.5px solid ${parcialAtivo?"#0e7490":"#a5f3fc"}`,borderRadius:8,padding:"6px 11px",fontSize:11,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap"}}>
              {parcialAtivo ? "↩ Pagar tudo" : "☑️ Pagar só alguns itens"}
            </button>
          </div>

          {!parcialAtivo ? (
            itensComCortesia.map((it,i)=>(
              <div key={i} style={{display:"flex",justifyContent:"space-between",padding:"5px 0",borderBottom:"1px dashed #f0f0f0",fontSize:13}}>
                <span>{it.qty}x {it.nome}{qtdCortesia(it) > 0 && <span style={{marginLeft:6,background:"#fdf4ff",color:"#a21caf",borderRadius:8,padding:"1px 7px",fontSize:10.5,fontWeight:700}}>🎁{rotuloCortesia(it).replace(/[()]/g,"")}</span>}</span><span style={{fontWeight:600}}>{fmtR(it.qty*it.preco)}</span>
              </div>
            ))
          ) : (
            <>
              <div style={{fontSize:11,color:"#0e7490",marginBottom:8,lineHeight:1.4}}>
                Marque o que este cliente está pagando agora. O resto continua aberto na mesa.
              </div>
              {todosItensFechar.map(it=>{
                const k = chaveItem(it);
                const n = Math.min(selParcial[k] || 0, it.qty);
                const mudar = (d)=>setSelParcial(s=>({ ...s, [k]: Math.max(0, Math.min(it.qty, (s[k]||0)+d)) }));
                return (
                  <div key={k} style={{display:"flex",alignItems:"center",gap:8,padding:"6px 0",borderBottom:"1px dashed #f0f0f0",fontSize:13,background:n?"#f0fdfa":"transparent"}}>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontWeight:n?700:500,color:"#333"}}>{it.nome}</div>
                      <div style={{fontSize:11,color:"#999"}}>{fmtR(it.preco)} cada · {it.qty} na conta</div>
                    </div>
                    <button onClick={()=>mudar(-1)} disabled={!n} style={{width:30,height:30,borderRadius:"50%",border:"none",background:n?"#fee2e2":"#f0f0f0",color:n?"#ef4444":"#ccc",fontWeight:800,fontSize:17,cursor:n?"pointer":"default"}}>−</button>
                    <span style={{minWidth:44,textAlign:"center",fontWeight:800,color:n?"#0e7490":"#aaa"}}>{n}/{it.qty}</span>
                    <button onClick={()=>mudar(+1)} disabled={n>=it.qty} style={{width:30,height:30,borderRadius:"50%",border:"none",background:n<it.qty?"#0e7490":"#f0f0f0",color:n<it.qty?"#fff":"#ccc",fontWeight:800,fontSize:17,cursor:n<it.qty?"pointer":"default"}}>+</button>
                    <span style={{minWidth:70,textAlign:"right",fontWeight:700,color:n?"#333":"#ccc"}}>{fmtR(n*it.preco)}</span>
                  </div>
                );
              })}
              <div style={{display:"flex",gap:8,marginTop:8}}>
                <button onClick={()=>setSelParcial(Object.fromEntries(todosItensFechar.map(it=>[chaveItem(it), it.qty])))} style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"6px 10px",fontSize:11,fontWeight:700,color:"#555",cursor:"pointer"}}>Marcar tudo</button>
                <button onClick={()=>setSelParcial({})} style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"6px 10px",fontSize:11,fontWeight:700,color:"#555",cursor:"pointer"}}>Limpar</button>
              </div>
              <div style={{marginTop:10,borderRadius:10,padding:"9px 12px",background:"#ecfeff",color:"#155e75",fontSize:12,display:"flex",justifyContent:"space-between",gap:8,flexWrap:"wrap"}}>
                <span>Pagando agora: <strong>{fmtR(valorSelecionado)}</strong></span>
                <span>Continua em aberto: <strong>{fmtR(Math.max(0, valorEscopo - valorSelecionado))}</strong></span>
              </div>
              {pagandoTudo && valorSelecionado > 0 && (
                <div style={{marginTop:6,fontSize:11,color:"#0e7490"}}>Todos os itens marcados: a conta fecha inteira, como no pagamento normal.</div>
              )}
            </>
          )}
          {cortesiaValor > 0 && (
            <div style={{paddingTop:8,fontSize:13}}>
              <div style={{display:"flex",justifyContent:"space-between",color:"#666",padding:"2px 0"}}><span>Subtotal</span><span>{fmtR(subtotalFechar)}</span></div>
              <div style={{display:"flex",justifyContent:"space-between",color:"#a21caf",fontWeight:700,padding:"2px 0"}}><span>🎁 Cortesia ({qtdItensCortesia} {qtdItensCortesia === 1 ? "item" : "itens"})</span><span>− {fmtR(cortesiaValor)}</span></div>
              {desc.valor > 0 && <div style={{display:"flex",justifyContent:"space-between",color:"#10b981",fontWeight:700,padding:"2px 0"}}><span>Desconto {desc.texto ? `(${desc.texto})` : ""}</span><span>− {fmtR(desc.valor)}</span></div>}
            </div>
          )}
          <div style={{display:"flex",justifyContent:"space-between",paddingTop:10,fontSize:16,fontWeight:800,color:"#7b1a0a"}}>
            <span>{parcialAtivo ? "Total a pagar agora" : "Total"}</span><span>{fmtR(totalComanda)}</span>
          </div>
        </div>
        {/* Cortesia: o dono escolhe o que a casa está dando. Sai do estoque e
            vai na nota, mas não é cobrado. */}
        {podeDarCortesia && itensFechar.length > 0 && (
        <div style={card2}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8}}>
            <div style={{fontWeight:700,fontSize:12,color:"#888",textTransform:"uppercase"}}>🎁 Cortesia</div>
            <button onClick={()=>{ if (cortesiaAberta) setSelCortesia({}); setCortesiaAberta(a=>!a); }}
              style={{background:cortesiaAberta?"#f0f0f0":"#fdf4ff",color:cortesiaAberta?"#666":"#a21caf",border:`1.5px solid ${cortesiaAberta?"#e0e0e0":"#f0abfc"}`,borderRadius:8,padding:"6px 11px",fontSize:11,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap"}}>
              {cortesiaAberta ? (cortesiaValor > 0 ? "✕ Tirar cortesia" : "✕ Fechar") : "Dar cortesia"}
            </button>
          </div>
          {cortesiaAberta && (
            <>
              <div style={{fontSize:11,color:"#a21caf",margin:"8px 0",lineHeight:1.4}}>
                Toque em <strong>+</strong> no que a casa está dando. O item sai do estoque e vai na nota, mas não é cobrado.
              </div>
              {itensFechar.map(it=>{
                const k = chaveItem(it);
                const n = Math.min(selCortesia[k] || 0, it.qty);
                const mudar = (d)=>setSelCortesia(s=>({ ...s, [k]: Math.max(0, Math.min(it.qty, Math.min(s[k]||0, it.qty)+d)) }));
                return (
                  <div key={k} style={{display:"flex",alignItems:"center",gap:8,padding:"6px 0",borderBottom:"1px dashed #f0f0f0",fontSize:13,background:n?"#fdf4ff":"transparent"}}>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontWeight:n?700:500,color:"#333"}}>{it.nome}</div>
                      <div style={{fontSize:11,color:"#999"}}>{fmtR(it.preco)} cada · {it.qty} na conta</div>
                    </div>
                    <button onClick={()=>mudar(-1)} disabled={!n} style={{width:30,height:30,borderRadius:"50%",border:"none",background:n?"#fee2e2":"#f0f0f0",color:n?"#ef4444":"#ccc",fontWeight:800,fontSize:17,cursor:n?"pointer":"default"}}>−</button>
                    <span style={{minWidth:44,textAlign:"center",fontWeight:800,color:n?"#a21caf":"#aaa"}}>{n}/{it.qty}</span>
                    <button onClick={()=>mudar(+1)} disabled={n>=it.qty} style={{width:30,height:30,borderRadius:"50%",border:"none",background:n<it.qty?"#a21caf":"#f0f0f0",color:n<it.qty?"#fff":"#ccc",fontWeight:800,fontSize:17,cursor:n<it.qty?"pointer":"default"}}>+</button>
                    <span style={{minWidth:70,textAlign:"right",fontWeight:700,color:n?"#a21caf":"#ccc"}}>{n ? "− " + fmtR(n*it.preco) : fmtR(0)}</span>
                  </div>
                );
              })}
              <div style={{display:"flex",gap:8,marginTop:8}}>
                <button onClick={()=>setSelCortesia(Object.fromEntries(itensFechar.map(it=>[chaveItem(it), it.qty])))} style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"6px 10px",fontSize:11,fontWeight:700,color:"#555",cursor:"pointer"}}>Tudo cortesia</button>
                <button onClick={()=>setSelCortesia({})} style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"6px 10px",fontSize:11,fontWeight:700,color:"#555",cursor:"pointer"}}>Limpar</button>
              </div>
              {cortesiaValor > 0 && (
                <div style={{marginTop:10,borderRadius:10,padding:"9px 12px",background:"#fdf4ff",color:"#86198f",fontSize:12,lineHeight:1.5}}>
                  {tudoCortesia
                    ? <>Tudo em cortesia: <strong>nada a cobrar</strong>. A venda fica registrada sem pagamento e sem nota fiscal.</>
                    : <>A casa está dando <strong>{fmtR(cortesiaValor)}</strong>. O cliente paga <strong>{fmtR(totalComanda)}</strong>{desc.valor > 0 ? " (já com o desconto)" : ""}.</>}
                </div>
              )}
            </>
          )}
        </div>
        )}
        <div style={tudoCortesia ? { display: "none" } : card2}>
          <div style={{fontWeight:700,fontSize:12,color:"#888",marginBottom:12,textTransform:"uppercase"}}>👥 Dividir</div>
          <div style={{display:"flex",alignItems:"center",justifyContent:"center",gap:20}}>
            <button onClick={()=>setDivSalao(Math.max(1,divSalao-1))} style={{width:40,height:40,borderRadius:"50%",border:"none",background:"#fee2e2",color:"#ef4444",fontWeight:800,fontSize:22,cursor:"pointer"}}>−</button>
            <div style={{textAlign:"center"}}><div style={{fontWeight:800,fontSize:28}}>{divSalao}</div><div style={{fontSize:12,color:"#888"}}>pessoa{divSalao>1?"s":""}</div></div>
            <button onClick={()=>setDivSalao(divSalao+1)} style={{width:40,height:40,borderRadius:"50%",border:"none",background:"#d1fae5",color:"#10b981",fontWeight:800,fontSize:22,cursor:"pointer"}}>+</button>
          </div>
          {divSalao>1&&<div style={{marginTop:10,background:"#fef3c7",borderRadius:10,padding:10,textAlign:"center"}}>
            <div style={{fontSize:12,color:"#92400e"}}>Cada pessoa paga</div>
            <div style={{fontWeight:800,fontSize:22,color:"#7b1a0a"}}>{fmtR(totalFechar/divSalao)}</div>
          </div>}
        </div>
        {/* Desconto (vale sobre o que sobrou depois da cortesia) */}
        {podeAjustarValor && !tudoCortesia && (
        <div style={card2}>
          <div style={{fontWeight:700,fontSize:12,color:"#888",marginBottom:10,textTransform:"uppercase"}}>🏷️ Desconto</div>
          <div style={{display:"flex",gap:6,marginBottom:descModo==="nenhum"?0:10}}>
            {[["nenhum","Sem"],["percentual","%"],["valor","R$"],["total","Cobrar"]].map(([k,l])=>(
              <button key={k} onClick={()=>{ setDescModo(k); setDescValor(""); }}
                style={{flex:1,padding:"8px 2px",borderRadius:10,border:`2px solid ${descModo===k?"#7b1a0a":"#e0e0e0"}`,background:descModo===k?"#fef0ed":"#fff",fontWeight:descModo===k?700:500,fontSize:12,cursor:"pointer",color:descModo===k?"#7b1a0a":"#555"}}>{l}</button>
            ))}
          </div>

          {descModo !== "nenhum" && (
            <>
              <div style={{display:"flex",alignItems:"center",gap:8}}>
                <input inputMode="decimal" value={descValor}
                  placeholder={descModo==="percentual" ? "10" : descModo==="valor" ? "0,00" : fmtR(baseDesconto).replace("R$ ","")}
                  onChange={e=>setDescValor(descModo==="percentual" ? e.target.value.replace(/[^\d,.]/g,"") : mascaraMoeda(e.target.value))}
                  style={{flex:1,minWidth:0,padding:"10px 12px",border:"1.5px solid #e0e0e0",borderRadius:9,fontSize:16,outline:"none",boxSizing:"border-box",color:"#333"}} />
                {descModo === "percentual" && (
                  <div style={{display:"flex",gap:5}}>
                    {["5","10"].map(p=>(
                      <button key={p} onClick={()=>setDescValor(p)}
                        style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"10px 11px",fontSize:12,cursor:"pointer",color:"#555",fontWeight:700}}>{p}%</button>
                    ))}
                  </div>
                )}
                {descModo === "total" && (
                  <button onClick={()=>{
                    // Arredonda para baixo no multiplo de 5 mais proximo: 51 -> 50, 63 -> 60
                    const alvo = Math.floor(baseDesconto / 5) * 5;
                    setDescValor(alvo > 0 ? mascaraMoeda(String(Math.round(alvo*100))) : "");
                  }} style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"10px 11px",fontSize:12,cursor:"pointer",color:"#555",fontWeight:700,whiteSpace:"nowrap"}}>↓ 5</button>
                )}
              </div>
              <div style={{fontSize:11,color:"#999",marginTop:6}}>
                {descModo==="percentual" ? (cortesiaValor > 0 ? "Percentual sobre o que sobrou depois da cortesia" : "Percentual sobre o total da comanda")
                  : descModo==="valor" ? "Quanto tirar da conta"
                  : "Quanto o cliente vai pagar — o desconto sai da diferença"}
              </div>
            </>
          )}

          {desc.erro && (
            <div style={{marginTop:8,background:"#fee2e2",color:"#991b1b",borderRadius:9,padding:"8px 11px",fontSize:12,fontWeight:600}}>
              {desc.erro}
            </div>
          )}

          {desc.valor > 0 && !desc.erro && (
            <div style={{marginTop:10,paddingTop:10,borderTop:"1px dashed #f0f0f0",fontSize:13}}>
              <div style={{display:"flex",justifyContent:"space-between",color:"#666",padding:"2px 0"}}>
                <span>{cortesiaValor > 0 ? "Depois da cortesia" : "Subtotal"}</span><span>{fmtR(baseDesconto)}</span>
              </div>
              <div style={{display:"flex",justifyContent:"space-between",color:"#10b981",fontWeight:700,padding:"2px 0"}}>
                <span>Desconto {desc.texto ? `(${desc.texto})` : ""}</span><span>− {fmtR(desc.valor)}</span>
              </div>
              <div style={{display:"flex",justifyContent:"space-between",fontSize:16,fontWeight:800,color:"#7b1a0a",paddingTop:6}}>
                <span>Total da comanda</span><span>{fmtR(totalComanda)}</span>
              </div>
            </div>
          )}
        </div>
        )}
        {/* Gorjeta — não é venda, é dinheiro da equipe */}
        {podeAjustarValor && !tudoCortesia && (
        <div style={card2}>
          <div style={{fontWeight:700,fontSize:12,color:"#888",marginBottom:10,textTransform:"uppercase"}}>🙏 Gorjeta</div>
          <div style={{display:"flex",gap:6,marginBottom:gorjModo==="nenhum"?0:10}}>
            {[["nenhum","Sem"],["percentual","%"],["valor","R$"],["recebido","Recebido"]].map(([k,l])=>(
              <button key={k} onClick={()=>{ setGorjModo(k); setGorjValor(""); }}
                style={{flex:1,padding:"8px 2px",borderRadius:10,border:`2px solid ${gorjModo===k?"#065f46":"#e0e0e0"}`,background:gorjModo===k?"#d1fae5":"#fff",fontWeight:gorjModo===k?700:500,fontSize:12,cursor:"pointer",color:gorjModo===k?"#065f46":"#555"}}>{l}</button>
            ))}
          </div>

          {gorjModo !== "nenhum" && (
            <>
              <div style={{display:"flex",alignItems:"center",gap:8}}>
                <input inputMode="decimal" value={gorjValor}
                  placeholder={gorjModo==="percentual" ? "10" : gorjModo==="valor" ? "0,00" : fmtR(totalComanda).replace("R$ ","")}
                  onChange={e=>setGorjValor(gorjModo==="percentual" ? e.target.value.replace(/[^\d,.]/g,"") : mascaraMoeda(e.target.value))}
                  style={{flex:1,minWidth:0,padding:"10px 12px",border:"1.5px solid #e0e0e0",borderRadius:9,fontSize:16,outline:"none",boxSizing:"border-box",color:"#333"}} />
                {gorjModo === "percentual" && (
                  <button onClick={()=>setGorjValor("10")}
                    style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"10px 12px",fontSize:12,cursor:"pointer",color:"#555",fontWeight:700,whiteSpace:"nowrap"}}>10%</button>
                )}
              </div>
              <div style={{fontSize:11,color:"#999",marginTop:6}}>
                {gorjModo==="percentual" ? "Percentual sobre o total da comanda"
                  : gorjModo==="valor" ? "Quanto o cliente deu a mais"
                  : "Quanto o cliente mandou no total — o que passar da conta vira gorjeta"}
              </div>
            </>
          )}

          {gor.erro && (
            <div style={{marginTop:8,background:"#fee2e2",color:"#991b1b",borderRadius:9,padding:"8px 11px",fontSize:12,fontWeight:600,lineHeight:1.4}}>
              {gor.erro}
            </div>
          )}

          {gor.valor > 0 && !gor.erro && (
            <div style={{marginTop:10,paddingTop:10,borderTop:"1px dashed #f0f0f0",fontSize:13}}>
              <div style={{display:"flex",justifyContent:"space-between",color:"#666",padding:"2px 0"}}>
                <span>Total da comanda</span><span>{fmtR(totalComanda)}</span>
              </div>
              <div style={{display:"flex",justifyContent:"space-between",color:"#065f46",fontWeight:700,padding:"2px 0"}}>
                <span>Gorjeta {gor.texto ? `(${gor.texto})` : ""}</span><span>+ {fmtR(gor.valor)}</span>
              </div>
              <div style={{display:"flex",justifyContent:"space-between",fontSize:16,fontWeight:800,color:"#7b1a0a",paddingTop:6}}>
                <span>A pagar</span><span>{fmtR(totalFechar)}</span>
              </div>
              <div style={{fontSize:10.5,color:"#999",marginTop:6,lineHeight:1.5}}>
                A gorjeta <strong>não entra no faturamento</strong> nem na nota fiscal — ela aparece
                separada no fechamento do dia e no relatório do garçom.
              </div>
            </div>
          )}
        </div>
        )}
        <div style={tudoCortesia ? { display: "none" } : card2}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
            <div style={{fontWeight:700,fontSize:12,color:"#888",textTransform:"uppercase"}}>💳 Pagamento</div>
            <button onClick={()=>{ const ligar=!pagDividido; setPagDividido(ligar); setLinhasPag(ligar?linhasPadrao():[]); setRecebidoDin(""); }}
              style={{background:pagDividido?"#7b1a0a":"#f0f0f0",color:pagDividido?"#fff":"#666",border:"none",borderRadius:8,padding:"6px 11px",fontSize:11,fontWeight:700,cursor:"pointer"}}>
              {pagDividido ? "↩ Uma forma só" : "✂️ Dividir formas"}
            </button>
          </div>

          {!pagDividido ? (
            <div style={{display:"flex",gap:8}}>
              {FORMAS_PAG.map(([k,l])=>(
                <button key={k} onClick={()=>setPagSalao(k)} style={{flex:1,padding:"10px 4px",borderRadius:12,border:`2px solid ${pagSalao===k?"#7b1a0a":"#e0e0e0"}`,background:pagSalao===k?"#fef0ed":"#fff",fontWeight:pagSalao===k?700:500,fontSize:12,cursor:"pointer",color:pagSalao===k?"#7b1a0a":"#555"}}>{l}</button>
              ))}
            </div>
          ) : (
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {linhasPag.map((linha,i)=>(
                <div key={i} style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                  <select value={linha.tipo}
                    onChange={e=>setLinhasPag(ls=>ls.map((l,j)=>j===i?{...l,tipo:e.target.value}:l))}
                    style={{width:112,flexShrink:0,padding:"9px 6px",border:"1.5px solid #e0e0e0",borderRadius:9,fontSize:13,fontWeight:600,color:"#555",background:"#fff",cursor:"pointer"}}>
                    {FORMAS_PAG.map(([k,l])=><option key={k} value={k}>{l}</option>)}
                  </select>
                  <input inputMode="decimal" value={linha.valor} placeholder="0,00"
                    onChange={e=>setLinhasPag(ls=>ls.map((l,j)=>j===i?{...l,valor:mascaraMoeda(e.target.value)}:l))}
                    style={{flex:1,minWidth:80,padding:"9px 10px",border:"1.5px solid #e0e0e0",borderRadius:9,fontSize:15,outline:"none",boxSizing:"border-box",color:"#333"}} />
                  <button onClick={()=>{
                    const outros = linhasPag.reduce((acc,l,j)=>j===i?acc:acc+parseMoedaGlobal(l.valor),0);
                    const resto = Math.max(0, parseFloat((valorPassar-outros).toFixed(2)));
                    // Passa pela mascara para ficar igual ao que o usuario digita
                    setLinhasPag(ls=>ls.map((l,j)=>j===i?{...l,valor: resto>0 ? mascaraMoeda(String(Math.round(resto*100))) : ""}:l));
                  }} style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"9px 10px",fontSize:11,cursor:"pointer",color:"#555",fontWeight:700,flexShrink:0}}>resto</button>
                  {linhasPag.length>1&&(
                    <button onClick={()=>setLinhasPag(ls=>ls.filter((_,j)=>j!==i))} title="Remover este lançamento"
                      style={{background:"#fee2e2",border:"none",borderRadius:8,padding:"9px 11px",fontSize:13,cursor:"pointer",color:"#ef4444",fontWeight:800,flexShrink:0}}>×</button>
                  )}
                </div>
              ))}

              <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
                <button onClick={()=>setLinhasPag(ls=>[...ls,{tipo:pagSalao,valor:""}])}
                  style={{background:"#eef2ff",border:"1.5px dashed #c7d2fe",borderRadius:9,padding:"8px 12px",fontSize:12,fontWeight:700,color:"#4338ca",cursor:"pointer"}}>
                  + Outro pagamento
                </button>
                {divSalao>1&&(
                  <button onClick={()=>{
                    // Duas pessoas, metade cada: o caixa nao precisa fazer a conta.
                    // O ultimo lancamento absorve o centavo que sobra da divisao.
                    const n = divSalao;
                    const parte = Math.floor((valorPassar*100)/n)/100;
                    const valores = Array.from({length:n},(_,i)=> i===n-1 ? parseFloat((valorPassar-parte*(n-1)).toFixed(2)) : parte);
                    setLinhasPag(valores.map((v,i)=>({ tipo: linhasPag[i]?.tipo || pagSalao, valor: mascaraMoeda(String(Math.round(v*100))) })));
                  }} style={{background:"#fef3c7",border:"1.5px solid #fcd34d",borderRadius:9,padding:"8px 12px",fontSize:12,fontWeight:700,color:"#92400e",cursor:"pointer"}}>
                    Dividir em {divSalao} partes iguais
                  </button>
                )}
              </div>

              <div style={{
                marginTop:2,borderRadius:10,padding:"9px 12px",fontSize:13,fontWeight:700,textAlign:"center",
                background: pagOk ? "#d1fae5" : "#fef3c7",
                color: pagOk ? "#065f46" : "#92400e",
              }}>
                {pagOk ? `✅ Fecha certo — ${fmtR(valorPassar)}`
                  : pagInfo.falta > 0 ? `Falta lançar ${fmtR(pagInfo.falta)}`
                  : `Passou ${fmtR(Math.abs(pagInfo.falta))} do total`}
              </div>
            </div>
          )}

          {/* Troco em dinheiro de quem passa a mais no cartão/Pix: "conta de 50,
              passa 55 e me volta 5". O cartão fica igual ao da maquininha e a
              gaveta desconta o dinheiro que saiu (pedido da dona, 11/12/2026). */}
          {mostraDevolver && (
            <div style={{marginTop:10,paddingTop:10,borderTop:"1px dashed #eee"}}>
              <div style={{fontSize:11,fontWeight:700,color:"#888",textTransform:"uppercase",marginBottom:4}}>💵 Troco em dinheiro</div>
              <div style={{fontSize:11,color:"#999",marginBottom:6,lineHeight:1.4}}>Cliente vai passar a mais no cartão/Pix e levar a diferença em dinheiro da gaveta.</div>
              <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                <input inputMode="decimal" value={devolverDin} placeholder="0,00"
                  onChange={e=>setDevolverDin(mascaraMoeda(e.target.value))}
                  style={{flex:1,minWidth:70,padding:"9px 10px",border:"1.5px solid #e0e0e0",borderRadius:9,fontSize:16,fontWeight:700,outline:"none",boxSizing:"border-box",color:"#333"}} />
                {[5,10,20,50].map(v=>(
                  <button key={v} onClick={()=>setDevolverDin(mascaraMoeda(String(v*100)))}
                    style={{background:"#f0f0f0",border:"none",borderRadius:8,padding:"9px 8px",fontSize:11,cursor:"pointer",color:"#555",fontWeight:700,flexShrink:0,whiteSpace:"nowrap"}}>R$ {v}</button>
                ))}
                {devolvido>0&&(
                  <button onClick={()=>setDevolverDin("")} title="Tirar o troco em dinheiro"
                    style={{background:"#fee2e2",border:"none",borderRadius:8,padding:"9px 10px",fontSize:12,cursor:"pointer",color:"#ef4444",fontWeight:800,flexShrink:0}}>×</button>
                )}
              </div>
              {devolvido>0&&(devolvidoErro
                ? <div style={{marginTop:8,background:"#fee2e2",color:"#991b1b",borderRadius:9,padding:"8px 11px",fontSize:12,fontWeight:600}}>{devolvidoErro}</div>
                : <div style={{marginTop:8,borderRadius:10,padding:"10px 12px",background:"#eff6ff",color:"#1e3a8a",fontSize:13,lineHeight:1.6,textAlign:"center"}}>
                    {pagDividido ? "Cartão/Pix" : pagSalao === "pix" ? "Passar no Pix" : "Passar na maquininha"}: <strong style={{fontSize:16}}>{fmtR(pagDividido ? eletronico : valorPassar)}</strong>
                    <br/>Devolver em dinheiro: <strong style={{fontSize:16}}>{fmtR(devolvido)}</strong>
                    <div style={{fontSize:10.5,color:"#64748b",marginTop:2}}>A venda continua {fmtR(totalComanda)}. Sai da gaveta sozinho; não precisa lançar saída.</div>
                  </div>)}
            </div>
          )}

          {/* Troco: "conta de 45, pagou com 50" -> o sistema diz "troco R$ 5" */}
          {trocoInfo.emDinheiro > 0 && (
            <div style={{marginTop:10,paddingTop:10,borderTop:"1px dashed #eee"}}>
              <div style={{fontSize:11,fontWeight:700,color:"#888",textTransform:"uppercase",marginBottom:6}}>💵 Cliente entregou em dinheiro</div>
              <div style={{display:"flex",alignItems:"center",gap:6}}>
                <input inputMode="decimal" value={recebidoDin} placeholder={trocoInfo.emDinheiro.toFixed(2).replace(".",",")}
                  onChange={e=>setRecebidoDin(mascaraMoeda(e.target.value))}
                  style={{flex:1,minWidth:70,padding:"9px 10px",border:"1.5px solid #e0e0e0",borderRadius:9,fontSize:16,fontWeight:700,outline:"none",boxSizing:"border-box",color:"#333"}} />
                {[trocoInfo.emDinheiro, 20, 50, 100, 200].filter((v,i,a)=>v>=trocoInfo.emDinheiro && a.indexOf(v)===i).slice(0,4).map((v,i)=>(
                  <button key={v} onClick={()=>setRecebidoDin(mascaraMoeda(String(Math.round(v*100))))}
                    style={{background:i===0?"#fef0ed":"#f0f0f0",border:"none",borderRadius:8,padding:"9px 7px",fontSize:11,cursor:"pointer",color:i===0?"#7b1a0a":"#555",fontWeight:700,flexShrink:0,whiteSpace:"nowrap"}}>
                    {i===0 ? "exato" : "R$ "+v}
                  </button>
                ))}
              </div>
              <div style={{marginTop:8,borderRadius:10,padding:"10px 12px",textAlign:"center",fontWeight:800,
                fontSize: trocoInfo.recebido>0 && trocoInfo.falta===0 ? 18 : 13,
                background: trocoInfo.recebido<=0 ? "#f8f8f8" : trocoInfo.falta>0 ? "#fef3c7" : "#d1fae5",
                color: trocoInfo.recebido<=0 ? "#999" : trocoInfo.falta>0 ? "#92400e" : "#065f46"}}>
                {trocoInfo.recebido<=0 ? "Opcional: informe quanto o cliente entregou para ver o troco"
                  : trocoInfo.falta>0 ? `${fmtR(trocoInfo.recebido)} é menos que os ${fmtR(trocoInfo.emDinheiro)} em dinheiro. Digite de novo ou toque em "exato" — dá para fechar assim mesmo.`
                  : trocoInfo.troco>0 ? `Troco: ${fmtR(trocoInfo.troco)}` : "✅ Valor exato, sem troco"}
              </div>
            </div>
          )}
        </div>
        <div style={{display:"flex",gap:8}}>
          <button onClick={async()=>{
            const nomeGarcom = garcomLogado?.nome||mesa.garcom||"—";
            const nomeCliente = fecharUma?sc.cliente:"";
            const abertura = fecharUma?(sc.abertura||mesa.abertura):mesa.abertura;

            // Se a impressora Bluetooth estiver conectada, usa ela direto
            const recibo = {
              mesa: mesa.id,
              cliente: nomeCliente,
              garcom: nomeGarcom,
              itens: itensComCortesia,
              subtotal: subtotalFechar,
              cortesia: cortesiaValor,
              desconto: desc.valor,
              descontoInfo: desc.texto,
              gorjeta: gor.valor,
              gorjetaInfo: gor.texto,
              total: totalComanda,
              pagamento: tudoCortesia ? "cortesia" : pagInfo.pagamentos.length === 1 ? pagInfo.pagamentos[0].tipo : "misto",
              pagamentoTexto: pagTexto,
              pagamentos: pagInfo.pagamentos,
              dinheiroDevolvido: devolvido,
              recebidoDinheiro: trocoInfo.recebido>0&&trocoInfo.falta===0 ? trocoInfo.recebido : 0,
              troco: trocoInfo.recebido>0&&trocoInfo.falta===0 ? trocoInfo.troco : 0,
              abertura: abertura,
              fechamento: new Date().toISOString(),
            };
            try {
              const r = await imprimirOuEnfileirar("recibo", recibo);
              avisarImpressao(r, "✅ Comanda impressa!");
              return;
            } catch (e) {
              console.warn("Falha ao imprimir:", e.message);
              avisarSemTermica(e.message);
            }

            const win = abrirJanelaImpressao('width=400,height=600');
            if (!win) return;
            win.document.write(`<!DOCTYPE html><html><head><title>Comanda Mesa ${mesa.id}</title><style>
              body{font-family:'Courier New',monospace;padding:20px;max-width:320px;margin:0 auto}
              h2{text-align:center;font-size:16px;margin-bottom:4px}
              .sub{text-align:center;font-size:12px;color:#666;margin-bottom:16px}
              .linha{display:flex;justify-content:space-between;font-size:13px;padding:3px 0;border-bottom:1px dashed #eee}
              .total{display:flex;justify-content:space-between;font-size:15px;font-weight:bold;padding:8px 0;border-top:2px solid #000;margin-top:8px}
              .info{font-size:12px;color:#555;margin-bottom:12px}
              .rodape{text-align:center;font-size:11px;color:#999;margin-top:16px}
              @media print{button{display:none}}
            </style></head><body>
              <h2>👑 Império dos Espetos</h2>
              <div class="sub">Comanda — Mesa ${mesa.id}${fecharUma?` | ${sc.label}`:""}</div>
              <div class="info">${nomeCliente&&nomeCliente!=="—"?'Cliente: '+nomeCliente+'<br>':''}${nomeGarcom&&nomeGarcom!=="—"?'Garçom: '+nomeGarcom+'<br>':''}Abertura: ${abertura?new Date(abertura).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'}):'-'}</div>
              ${itensComCortesia.map(it=>`<div class="linha"><span>${it.qty||1}x ${it.nome}${rotuloCortesia(it)}</span><span>${fmtBR(((it.qty||1)*it.preco))}</span></div>`).join('')}
              ${cortesiaValor > 0 || desc.valor > 0 ? `<div class="linha"><span>Subtotal</span><span>${fmtBR(subtotalFechar)}</span></div>` : ''}
              ${cortesiaValor > 0 ? `<div class="linha"><span>Cortesia</span><span>− ${fmtBR(cortesiaValor)}</span></div>` : ''}
              ${desc.valor > 0 ? `<div class="linha"><span>Desconto${desc.texto?' ('+desc.texto+')':''}</span><span>− ${fmtBR(desc.valor)}</span></div>` : ''}
              <div class="total"><span>TOTAL</span><span>${fmtBR(totalComanda)}</span></div>
              ${gor.valor > 0 ? `<div class="linha"><span>Gorjeta${gor.texto?' ('+gor.texto+')':''}</span><span>+ ${fmtBR(gor.valor)}</span></div>
              <div class="total"><span>A PAGAR</span><span>${fmtBR(totalFechar)}</span></div>` : ''}
              <div class="info" style="margin-top:12px">Pagamento: ${pagTexto}${devolvido > 0 ? " — " + fmtBR(valorPassar) : ""}</div>
              ${devolvido > 0 ? `<div class="total"><span>TROCO EM DINHEIRO</span><span>${fmtBR(devolvido)}</span></div>` : ""}
              <div class="rodape">Obrigado pela visita! 🍢</div>
              <br><button onclick="window.print()">🖨️ Imprimir</button>
            </body></html>`);
            win.document.close();
            setTimeout(()=>win.print(),500);
          }} style={{background:T.grayLL,color:T.gray,border:`1px solid ${T.grayL}`,borderRadius:T.radiusS,padding:"12px 0",fontWeight:600,fontSize:14,cursor:"pointer",flex:1}}>🖨️ Imprimir</button>
          <button disabled={!podeConfirmar}
            onClick={()=>{
              // Parte dos itens: registra so eles e deixa o resto na mesa
              if (parcialAtivo && !pagandoTudo) {
                return fecharParcial({ itensSel: itensComCortesia, indices: indicesEscopo,
                  rotulo: indicesEscopo.length === 1 ? (mesa.subComandas[indicesEscopo[0]]?.label || sc.label) : "Mesa inteira",
                  pagamentos: pagInfo.pagamentos, descInfo: descontoInfo, gorjInfo: gorjetaInfo, devolvido });
              }
              const cortMapa = podeDarCortesia ? selCortesia : null;
              return fecharUma ? fecharComanda(scIdx,pagInfo.pagamentos,descontoInfo,gorjetaInfo,cortMapa,devolvido) : fecharMesa(pagInfo.pagamentos,descontoInfo,gorjetaInfo,cortMapa,devolvido);
            }}
            style={{...BP2(podeConfirmar?"linear-gradient(135deg,#065f46,#10b981)":"#ccc"),flex:2,cursor:podeConfirmar?"pointer":"not-allowed"}}>
            {tudoCortesia ? "🎁 Confirmar cortesia" : `✅ Confirmar — ${fmtR(valorPassar)}${devolvido > 0 && !devolvidoErro ? ` (devolver ${fmtR(devolvido)})` : ""}`}{parcialAtivo && !pagandoTudo ? " (parcial)" : ""}
          </button>
        </div>
      </div>
    </div>
    );
  }

  // TELA TROCA DE MESA
  if(telaSalao==="trocar"&&mesa) {
    return <TrocaDeMesa mesa={mesa} mesas={mesas} onVoltar={() => setTelaSalao("comanda")} onConfirmar={trocarDeMesa} />;
  }

  // TELA COMANDA
  if(telaSalao==="comanda"&&mesa) {
    return (
      <div style={{background:T.cream,minHeight:"100%"}}>
        {toastSalao&&<div style={{position:"fixed",top:20,left:"50%",transform:"translateX(-50%)",background:toastSalao.cor,color:"#fff",borderRadius:16,padding:"14px 28px",fontWeight:700,fontSize:15,zIndex:9999,boxShadow:"0 8px 32px rgba(0,0,0,0.3)",minWidth:200,textAlign:"center",animation:"slideDown 0.3s ease"}}>{toastSalao.txt}</div>}
        <div style={H2}>
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:8}}>
            <button style={BK2} onClick={()=>{setSel(null);setTelaSalao("mapa");}}>← Salão</button>
            <div style={{fontWeight:800,fontSize:18,flex:1}}>{mesa.nome || `Mesa ${mesa.id}`}</div>
            <div style={{textAlign:"right"}}><div style={{fontSize:11,opacity:0.7}}>Total mesa</div><div style={{fontWeight:800,fontSize:18,color:"#f0c040"}}>{fmtR(totalAcumulado)}</div></div>
          </div>

          {/* Tabs de sub-comandas. Quebram linha (com o nome da pessoa elas
              ficaram maiores e o "+ Comanda" sumia para fora da tela) */}
          <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:8,paddingBottom:2}}>
            {(mesa.subComandas||[]).map((s,i)=>(
              <div key={s.id} style={{flexShrink:0,display:"flex",alignItems:"center",gap:0}}>
                <button onClick={()=>setSelSC(i)} style={{
                  padding:"5px 10px", borderRadius:mesa.subComandas.length>1?"20px 0 0 20px":"20px",
                  border:"none", cursor:"pointer", fontSize:12, fontWeight:i===scIdx?700:500,
                  background:i===scIdx?"rgba(255,255,255,0.95)":"rgba(255,255,255,0.2)",
                  color:i===scIdx?"#7b1a0a":"rgba(255,255,255,0.85)",
                }}>
                  {s.label}
                  {/* Nome de quem e a comanda: so "Comanda 1, Comanda 2" nao dizia de quem era */}
                  {s.cliente?.trim() && (
                    <span style={{marginLeft:4,fontWeight:800,display:"inline-block",maxWidth:110,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",verticalAlign:"bottom"}}>· {s.cliente.trim()}</span>
                  )}
                  {(totMesa(s.itens)+(s.rodadas||[]).reduce((ss,r)=>ss+totMesa(r.itens),0))>0 &&
                    <span style={{marginLeft:4,fontSize:10,opacity:0.8}}>
                      {fmtR(totMesa(s.itens)+(s.rodadas||[]).reduce((ss,r)=>ss+totMesa(r.itens),0))}
                    </span>
                  }
                </button>
                {/* Botão remover comanda — só aparece quando há mais de 1 */}
                {mesa.subComandas.length>1&&podeLancar&&(
                  <button onClick={()=>{
                    const temItens = s.itens.length>0||(s.rodadas||[]).length>0;
                    if(temItens && !window.confirm(`Remover ${s.label}? Os itens serão perdidos.`)) return;
                    const novas = mesa.subComandas.filter((_,idx)=>idx!==i);
                    upd({...mesa, subComandas:novas});
                    setSelSC(Math.min(i, novas.length-1));
                    msgSalao(`${s.label} removida.`,"#f59e0b");
                  }} style={{
                    padding:"5px 7px", borderRadius:"0 20px 20px 0",
                    border:"none", cursor:"pointer", fontSize:11,
                    background:i===scIdx?"rgba(255,255,255,0.75)":"rgba(255,255,255,0.15)",
                    color:i===scIdx?"#ef4444":"rgba(255,255,255,0.6)",
                    borderLeft:`1px solid ${i===scIdx?"rgba(239,68,68,0.3)":"rgba(255,255,255,0.1)"}`,
                  }}>✕</button>
                )}
              </div>
            ))}
            {podeLancar&&(
              <button onClick={novaComanda} style={{flexShrink:0,padding:"5px 10px",borderRadius:20,border:"1px dashed rgba(255,255,255,0.5)",background:"transparent",color:"rgba(255,255,255,0.7)",fontSize:12,cursor:"pointer"}}>
                + Comanda
              </button>
            )}
          </div>

          {/* Dados da sub-comanda ativa */}
          <div style={{display:"flex",flexDirection:"column",gap:5}}>
            <input value={sc.cliente||""} onChange={e=>{const scs=mesa.subComandas.map((s,i)=>i===scIdx?{...s,cliente:e.target.value}:s);upd({...mesa,subComandas:scs});}} placeholder={`🧑 Cliente — ${sc.label}...`} style={{background:"rgba(255,255,255,0.95)",border:"1px solid rgba(255,255,255,0.5)",color:"#1C1917",borderRadius:8,padding:"6px 10px",fontSize:13,outline:"none"}}/>
            <div style={{display:"flex",gap:8}}>
              {garcomLogado ? (
                <div style={{flex:1,background:"rgba(255,255,255,0.95)",border:"1px solid rgba(255,255,255,0.5)",color:"#1C1917",borderRadius:8,padding:"6px 10px",fontSize:13,display:"flex",alignItems:"center",gap:6}}>
                  🧑‍🍳 <strong>{garcomLogado.nome}</strong>
                </div>
              ) : (
                <input value={mesa.garcom||""} onChange={e=>upd({...mesa,garcom:e.target.value})} placeholder="👤 Garçom..." style={{flex:1,background:"rgba(255,255,255,0.95)",border:"1px solid rgba(255,255,255,0.5)",color:"#1C1917",borderRadius:8,padding:"6px 10px",fontSize:13,outline:"none"}}/>
              )}
              <button onClick={()=>upd({...mesa,status:mesa.status==="chamando"?"ocupada":"chamando"})} style={{background:mesa.status==="chamando"?"#f59e0b":"rgba(255,255,255,0.2)",border:"none",color:"#fff",borderRadius:8,padding:"6px 10px",cursor:"pointer",fontWeight:700,fontSize:12}}>
                🔔 {mesa.status==="chamando"?"Cancelar":"Chamar"}
              </button>
            </div>
          </div>
        </div>

        <div style={{padding:"12px 14px"}}>
          {sc.itens.length===0&&(sc.rodadas||[]).length===0?(
            <div style={{textAlign:"center",padding:"30px 0",color:"#ccc"}}><div style={{fontSize:36}}>🍢</div><div style={{marginTop:6,fontSize:14}}>{sc.label} vazia</div></div>
          ):(
            <div style={card2}>
              <div style={{fontWeight:700,fontSize:12,color:"#888",marginBottom:8,textTransform:"uppercase"}}>{rotuloComanda(sc)} — Itens</div>
              {sc.itens.map((it,i)=>(
                <div key={chaveLinha(it)} style={{padding:"7px 0",borderBottom:"1px dashed #f0f0f0"}}>
                  <div style={{display:"flex",alignItems:"center",gap:8}}>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontWeight:600,fontSize:13}}>{it.nome} <EtiquetaEstoque info={estoqueDe(nomesDoEstoque(it))} style={{marginLeft:4}} /></div>
                      {it.nota
                        ? <div onClick={()=>abrirNota(it)} style={{fontSize:12,color:"#c2410c",fontWeight:700,cursor:"pointer"}}>📝 {it.nota}</div>
                        : <div style={{fontSize:11,color:"#888"}}>{fmtR(it.preco)} cada</div>}
                    </div>
                    <button onClick={()=>abrirNota(it)} title="Observação deste item" style={{height:26,borderRadius:13,border:`1.5px solid ${it.nota?"#fdba74":"#e5e7eb"}`,background:it.nota?"#fff7ed":"#fff",color:it.nota?"#c2410c":"#666",fontWeight:700,fontSize:11,padding:"0 8px",cursor:"pointer",flexShrink:0}}>📝{it.nota?"":" obs"}</button>
                    <div style={{display:"flex",alignItems:"center",gap:5}}>
                      <button onClick={()=>chgQty(chaveLinha(it),-1)} style={{width:26,height:26,borderRadius:"50%",border:"none",background:"#fee2e2",color:"#ef4444",fontWeight:800,fontSize:15,cursor:"pointer"}}>−</button>
                      <span style={{fontWeight:800,minWidth:18,textAlign:"center"}}>{it.qty||1}</span>
                      <button onClick={()=>chgQty(chaveLinha(it),1)} style={{width:26,height:26,borderRadius:"50%",border:"none",background:"#d1fae5",color:"#10b981",fontWeight:800,fontSize:15,cursor:"pointer"}}>+</button>
                    </div>
                    <div style={{fontWeight:800,fontSize:13,color:"#7b1a0a",minWidth:50,textAlign:"right"}}>{fmtR((it.qty||1)*it.preco)}</div>
                  </div>
                  {notaAberta?.chave===chaveLinha(it)&&(
                    <div style={{marginTop:8,background:"#fff7ed",border:"1.5px solid #fdba74",borderRadius:10,padding:10}}>
                      <div style={{fontSize:11,fontWeight:700,color:"#9a3412",marginBottom:6}}>Observação para a cozinha{(it.qty||1)>1?` (${it.qty} unidades nesta linha)`:""}</div>
                      <input autoFocus value={notaAberta.texto} onChange={e=>setNotaAberta(n=>({...n,texto:e.target.value}))} placeholder="ex.: sem salada" maxLength={80}
                        onKeyDown={e=>{ if(e.key==="Enter") salvarNota(it, 1); }}
                        style={{width:"100%",padding:"9px 10px",border:"1.5px solid #fdba74",borderRadius:8,fontSize:14,outline:"none",boxSizing:"border-box",background:"#fff"}}/>
                      <div style={{display:"flex",gap:5,flexWrap:"wrap",marginTop:6}}>
                        {NOTAS_RAPIDAS.map(n=>(
                          <button key={n} onClick={()=>setNotaAberta(x=>({...x,texto:x.texto&&!x.texto.toLowerCase().includes(n)?`${x.texto}, ${n}`:(x.texto||n)}))} style={{padding:"5px 9px",borderRadius:14,border:"1px solid #fed7aa",background:"#fff",color:"#9a3412",fontSize:11.5,cursor:"pointer"}}>{n}</button>
                        ))}
                      </div>
                      <div style={{display:"flex",gap:6,marginTop:8,flexWrap:"wrap"}}>
                        <button onClick={()=>salvarNota(it, 1)} style={{flex:1,minWidth:110,background:"#c2410c",color:"#fff",border:"none",borderRadius:8,padding:"9px 6px",fontWeight:700,fontSize:12,cursor:"pointer"}}>{(it.qty||1)>1?"Salvar só para 1":"Salvar"}</button>
                        {(it.qty||1)>1&&<button onClick={()=>salvarNota(it, it.qty)} style={{flex:1,minWidth:110,background:"#fff",color:"#c2410c",border:"1.5px solid #c2410c",borderRadius:8,padding:"9px 6px",fontWeight:700,fontSize:12,cursor:"pointer"}}>Para os {it.qty}</button>}
                        {it.nota&&<button onClick={()=>salvarNota(it, it.qty||1, "")} style={{background:"#fff",color:"#666",border:"1px solid #ddd",borderRadius:8,padding:"9px 10px",fontSize:12,cursor:"pointer"}}>Tirar obs</button>}
                        <button onClick={()=>setNotaAberta(null)} style={{background:"#f0f0f0",color:"#555",border:"none",borderRadius:8,padding:"9px 10px",fontSize:12,cursor:"pointer"}}>Cancelar</button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
              {(sc.rodadas||[]).length>0&&<div style={{fontSize:11,color:"#aaa",marginTop:6}}>+ {fmtR((sc.rodadas||[]).reduce((s,r)=>s+totMesa(r.itens),0))} em {(sc.rodadas||[]).length} rodada{(sc.rodadas||[]).length>1?"s":""} anteriores</div>}
              <div style={{display:"flex",justifyContent:"space-between",paddingTop:8,fontSize:15,fontWeight:800,color:"#7b1a0a"}}><span>Total {sc.label}</span><span>{fmtR(totalSCAtual)}</span></div>
            </div>
          )}
          {(sc.rodadas||[]).length>0&&(
            <RodadasEditor rodadas={sc.rodadas} isDono={isDono} onSave={(novasRodadas) => {
              upd({...mesa, subComandas:mesa.subComandas.map((s,i)=>i===scIdx?{...s,rodadas:novasRodadas}:s)});
            }} onReimprimir={podeLancar ? (rodada) => imprimirCozinha(rodada, mesa.id, sc.label, { reimpressao: true }) : null}
              onMandarCozinha={podeLancar ? (rodada, ri) => mandarRodadaCozinha(rodada, ri) : null} />
          )}
          {ehMesaEquipe(mesa)&&(
            <div style={{background:"#ecfeff",border:"1.5px solid #a5f3fc",borderRadius:12,padding:"10px 12px",fontSize:12.5,color:"#155e75",lineHeight:1.5,marginBottom:10}}>
              👥 <strong>Mesa da equipe.</strong> O que for lançado aqui sai do estoque, mas <strong>não entra no caixa</strong> nem no faturamento. Escreva o nome da pessoa na comanda.
            </div>
          )}
          <ResumoMesa mesa={mesa} />
          <div style={{...card2}}>
            <textarea value={mesa.obs||""} onChange={e=>upd({...mesa,obs:e.target.value})} placeholder="⚠️ Observação geral da mesa (ex.: alergia). Para um item só, use o 📝 no item." rows={2} style={{width:"100%",border:"none",outline:"none",fontSize:13,color:"#555",resize:"none",fontFamily:"inherit",background:"transparent",boxSizing:"border-box"}}/>
          </div>
        </div>

        <div style={{padding:"0 14px 16px",display:"flex",flexDirection:"column",gap:8}}>
          <div style={{display:"flex",gap:8}}>
            {podeLancar&&<button onClick={()=>setTelaSalao("adicionar")} style={{...BP2("linear-gradient(135deg,#7b1a0a,#c0392b)",true)}}>🍢 Adicionar</button>}
            {podeLancar&&sc.itens.length>0&&(
              <button onClick={()=>{
                const rodada={id:novoIdRodada(),hora:new Date().toISOString(),itens:[...sc.itens]};
                const novasRodadas=[...(sc.rodadas||[]),rodada];
                upd({...mesa, subComandas:mesa.subComandas.map((s,i)=>i===scIdx?{...s,itens:[],rodadas:novasRodadas}:s)});
                msgSalao(`🔥 ${sc.label} enviada à cozinha!`);
                imprimirCozinha(rodada, mesa.id, sc.label);
              }} style={{...BP2("linear-gradient(135deg,#1d4ed8,#2563eb)",true)}}>🔥 Cozinha</button>
            )}
          </div>
          {/* Bebida, porcao ja entregue, doce: entra na conta sem gastar papel
              nem mandar a cozinha preparar de novo. Antes, o unico jeito de
              tirar o item da lista de pendentes era imprimir. */}
          {podeLancar&&sc.itens.length>0&&(
            <button onClick={()=>{
              const rodada={id:novoIdRodada(),hora:new Date().toISOString(),itens:[...sc.itens],semCozinha:true};
              upd({...mesa, subComandas:mesa.subComandas.map((s,i)=>i===scIdx?{...s,itens:[],rodadas:[...(s.rodadas||[]),rodada]}:s)});
              msgSalao(`📝 Lançado na conta de ${sc.cliente || sc.label} — sem imprimir`, "#0e7490");
            }} style={{background:"#fff",color:"#0e7490",border:"1.5px solid #a5f3fc",borderRadius:12,padding:"11px 0",fontWeight:700,fontSize:14,cursor:"pointer",width:"100%"}}>
              📝 Só lançar na conta (não imprime)
            </button>
          )}
          {/* Botão enviar TODAS as comandas de uma vez — só aparece com 2+ comandas com itens pendentes */}
          {podeLancar&&mesa.subComandas.length>1&&mesa.subComandas.filter(s=>s.itens.length>0).length>1&&(
            <button onClick={()=>{
              let novasSCs = [...mesa.subComandas];
              msgSalao(`🔥 Todas as comandas enviadas à cozinha!`);
              mesa.subComandas.forEach((s,i)=>{
                if(s.itens.length===0) return;
                const rodada={id:novoIdRodada(),hora:new Date().toISOString(),itens:[...s.itens]};
                novasSCs[i]={...novasSCs[i],itens:[],rodadas:[...(novasSCs[i].rodadas||[]),rodada]};
                imprimirCozinha(rodada, mesa.id, s.label);
              });
              upd({...mesa, subComandas:novasSCs});
            }} style={{...BP2("linear-gradient(135deg,#0e4fa8,#1d4ed8)"),display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
              🔥 Enviar todas à cozinha
            </button>
          )}
          {(perfil==="caixa"||isDono)?(
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {/* Botão imprimir comanda para conferência */}
              {totalAcumulado>0&&(
                <button onClick={async()=>{
                  const nomeGarcom = garcomLogado?.nome||mesa.garcom||"—";
                  const todosItens = (mesa.subComandas||[]).flatMap(s=>[...(s.rodadas||[]).flatMap(r=>r.itens),...s.itens])
                    .reduce((acc,it)=>{const ex=acc.find(i=>chaveItem(i)===chaveItem(it));if(ex)ex.qty+=(it.qty||1);else acc.push({...it,qty:it.qty||1});return acc;},[]);
                  const clienteNome = (mesa.subComandas||[]).map(s=>s.cliente).filter(Boolean).join(", ") || "—";

                  // Se a impressora Bluetooth estiver conectada, usa ela direto
                  const conta = {
                    mesa: mesa.id,
                    cliente: clienteNome,
                    garcom: nomeGarcom,
                    itens: todosItens,
                    total: totalAcumulado,
                    pagamento: null,
                    abertura: mesa.abertura,
                    fechamento: new Date().toISOString(),
                  };
                  try {
                    const r = await imprimirOuEnfileirar("recibo", conta);
                    avisarImpressao(r, "✅ Comanda impressa!");
                    return;
                  } catch (e) {
                    console.warn("Falha ao imprimir:", e.message);
                    avisarSemTermica(e.message);
                  }

                  const win = abrirJanelaImpressao('width=400,height=650');
                  if (!win) return;
                  const agora = new Date();
                  win.document.write(`<!DOCTYPE html><html>
<head><title>Comanda Mesa ${mesa.id}</title>
<style>
  body{font-family:'Courier New',monospace;padding:20px;max-width:320px;margin:0 auto}
  h2{text-align:center;font-size:16px;margin:0 0 2px}
  .sub{text-align:center;font-size:12px;color:#666;margin-bottom:14px}
  hr{border:none;border-top:2px dashed #000;margin:8px 0}
  .info{font-size:12px;color:#555;margin-bottom:10px;line-height:1.7}
  .linha{display:flex;justify-content:space-between;font-size:13px;padding:4px 0;border-bottom:1px dashed #eee}
  .total{display:flex;justify-content:space-between;font-size:16px;font-weight:bold;padding:10px 0;border-top:2px solid #000;margin-top:6px}
  .rodape{text-align:center;font-size:11px;color:#999;margin-top:14px}
  @media print{button{display:none}}
</style>
</head>
<body>
  <h2>👑 Império dos Espetos</h2>
  <div class="sub">Comanda — Mesa ${mesa.id}</div>
  <hr>
  <div class="info">
    ${(mesa.subComandas||[]).map(s=>s.cliente).filter(Boolean).length>0?`Cliente: <strong>${(mesa.subComandas||[]).map(s=>s.cliente).filter(Boolean).join(", ")}</strong><br>`:""}
    ${nomeGarcom&&nomeGarcom!=="—"?`Garçom: <strong>${nomeGarcom}</strong><br>`:""}
    Data: <strong>${agora.toLocaleDateString('pt-BR')}</strong> &nbsp; ${agora.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}
  </div>
  <hr>
  ${todosItens.map(it=>`<div class="linha"><span>${it.qty||1}x ${it.nome}</span><span>${fmtBR(((it.qty||1)*it.preco))}</span></div>`).join('')}
  <div class="total"><span>TOTAL</span><span>${fmtBR(totalAcumulado)}</span></div>
  <div class="rodape">Obrigado pela visita! 🍢</div>
</body></html>`);
                  win.document.close();
                  setTimeout(()=>win.print(),400);
                }} style={{background:T.grayLL,color:T.dark,border:`1px solid ${T.grayL}`,borderRadius:T.radiusS,padding:"11px 0",fontWeight:600,fontSize:14,cursor:"pointer",width:"100%"}}>
                  🖨️ Imprimir conta (caixa)
                </button>
              )}
              {ehMesaEquipe(mesa) ? (<>
                <button onClick={()=>registrarConsumoEquipe([scIdx])} disabled={totalSCAtual===0} style={BP2(totalSCAtual>0?"linear-gradient(135deg,#0e7490,#0891b2)":"#ccc")}>
                  👥 Registrar consumo{sc.cliente?` de ${sc.cliente}`:mesa.subComandas.length>1?` — ${rotuloComanda(sc)}`:""}
                </button>
                {mesa.subComandas.filter(s=>(s.itens||[]).length||(s.rodadas||[]).length).length>1&&(
                  <button onClick={()=>registrarConsumoEquipe(mesa.subComandas.map((_,i)=>i))} style={{background:"#fff",color:"#0e7490",border:"1.5px solid #67e8f9",borderRadius:12,padding:"11px 0",fontWeight:700,fontSize:14,cursor:"pointer",width:"100%"}}>
                    👥 Registrar todas as comandas da equipe
                  </button>
                )}
              </>) : (
              <button onClick={()=>setTelaSalao("fechar")} style={BP2(totalAcumulado>0?mesa.status==="conta"?"linear-gradient(135deg,#8b5cf6,#7c3aed)":"linear-gradient(135deg,#065f46,#10b981)":"#ccc")} disabled={totalAcumulado===0}>
                {mesa.status==="conta"?"💳 Receber pagamento":mesa.subComandas.length>1?`✅ Fechar ${rotuloComanda(sc)}`:  "✅ Fechar comanda"}{totalSCAtual>0?` — ${fmtR(totalSCAtual)}`:""}
              </button>
              )}
              {mesa.status==="conta"&&mesa.solicitadoPor&&(
                <div style={{background:"#ede9fe",borderRadius:10,padding:"8px 12px",fontSize:12,color:"#7c3aed",fontWeight:600,textAlign:"center"}}>
                  📨 Solicitado por {mesa.solicitadoPor} às {new Date(mesa.solicitadoEm).toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"})}
                </div>
              )}
            </div>
          ):(
            totalAcumulado>0&&(
              <button onClick={()=>{
                // Tocar de novo nao grava nada: cada gravacao a mais disputava
                // a mesa com o caixa na hora de fechar.
                if (mesa.status === "conta") { msgSalao("✅ O caixa já recebeu o pedido de fechamento","#8b5cf6"); return; }
                upd({...mesa,status:"conta",solicitadoPor:mesa.garcom||garcomLogado?.nome||"Garçom",solicitadoEm:new Date().toISOString()});
                msgSalao("📨 Fechamento solicitado ao caixa!","#8b5cf6");
              }} style={BP2(mesa.status==="conta"?"#8b5cf6":"linear-gradient(135deg,#7c3aed,#6d28d9)")}>
                {mesa.status==="conta"?"✅ Fechamento já solicitado":"📨 Solicitar fechamento ao caixa"}
              </button>
            )
          )}
          {podeLancar && onTransferirMesa && mesa.tipo !== "funcionarios" && (temItens(mesa) || mesa.status !== "livre") && (
            <button onClick={()=>setTelaSalao("trocar")} style={{background:"#fff",color:"#7b1a0a",border:"1.5px solid #e8d5cf",borderRadius:12,padding:"11px 0",fontWeight:700,fontSize:14,cursor:"pointer",width:"100%"}}>
              🔀 Trocar de mesa
            </button>
          )}
          <button onClick={()=>{setSel(null);setTelaSalao("mapa");}} style={{background:"none",border:"none",color:"#aaa",fontSize:13,cursor:"pointer",padding:"6px 0"}}>← Voltar ao Salão</button>
          {isDono && (temItens(mesa) || mesa.status !== "livre") && (
            <BotaoLiberarMesa mesa={mesa} onLiberada={(versao, dados) => {
              if (dados && onMesaAtualizada) onMesaAtualizada(mesa.id, versao, dados);
              else upd(mesaZerada(mesa));
              setSel(null); setTelaSalao("mapa");
              msgSalao(`🔓 Mesa ${mesa.id} liberada sem cobrança`, "#6b7280");
            }} />
          )}
        </div>
      </div>
    );
  }

  // MAPA DE MESAS
  return (
    <div style={{background:T.cream,minHeight:"100%"}}>
      {toastSalao&&<div style={{position:"fixed",top:20,left:"50%",transform:"translateX(-50%)",background:toastSalao.cor,color:"#fff",borderRadius:16,padding:"14px 28px",fontWeight:700,fontSize:15,zIndex:9999,boxShadow:"0 8px 32px rgba(0,0,0,0.3)",minWidth:200,textAlign:"center",animation:"slideDown 0.3s ease"}}>{toastSalao.txt}</div>}
      {ultimaVenda && (
        <div style={{background:"#d1fae5",borderBottom:"1px solid #a7f3d0",padding:"10px 14px",display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
          <div style={{flex:1,minWidth:150,fontSize:13,color:"#065f46",fontWeight:700}}>
            ✅ Mesa {ultimaVenda.mesa} paga — {fmtR(Number(ultimaVenda.total)||0)}
            <div style={{fontSize:11,fontWeight:500,opacity:0.8}}>{ultimaVenda.pagamentoTexto || ""}</div>
            {Number(ultimaVenda.dinheiroDevolvido) > 0 && <div style={{fontSize:13,fontWeight:800,color:"#1d4ed8"}}>💵 Devolver {fmtR(Number(ultimaVenda.dinheiroDevolvido))} em dinheiro</div>}
          </div>
          <button onClick={()=>imprimirComprovante(ultimaVenda)} style={{background:"#065f46",color:"#fff",border:"none",borderRadius:9,padding:"9px 14px",fontWeight:800,fontSize:12,cursor:"pointer",flexShrink:0}}>
            🖨️ Imprimir comprovante
          </button>
          <button onClick={()=>setUltimaVenda(null)} title="Fechar aviso" style={{background:"transparent",border:"none",color:"#065f46",fontSize:18,fontWeight:800,cursor:"pointer",padding:"0 4px",flexShrink:0}}>×</button>
        </div>
      )}
      {/* Mesa que ficou aberta com itens na virada do dia (06:00). Antes ela
          sumia do mapa; agora o servidor a traz para hoje com "veioDe". */}
      {(() => {
        const antigas = mesas.filter(m => m.veioDe && m.status !== "livre");
        if (!antigas.length) return null;
        const dia = (s) => String(s).slice(8, 10) + "/" + String(s).slice(5, 7);
        return (
          <div style={{background:"#fef3c7",borderBottom:"1px solid #fcd34d",padding:"10px 14px",fontSize:13,color:"#92400e",fontWeight:700}}>
            ⚠️ {antigas.length === 1 ? "Ficou uma mesa aberta" : `Ficaram ${antigas.length} mesas abertas`} de outro dia:{" "}
            {antigas.map(m => `${m.nome || "Mesa " + m.id} (desde ${dia(m.veioDe)})`).join(", ")}
            <div style={{fontSize:11,fontWeight:500,marginTop:2}}>
              O que estava lançado continua nela. Feche a conta{isDono ? " ou, se já foi paga, use \"Liberar mesa sem cobrar\"" : " ou avise o caixa"}.
            </div>
          </div>
        );
      })()}
      <div style={{background:`linear-gradient(135deg,${T.wineD},${T.wine})`,color:"#fff",padding:"12px 16px"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
          <div>
            <div style={{fontSize:11,opacity:0.7,textTransform:"uppercase"}}>{isDono?"👑 Dono":perfil==="caixa"?"💁‍♀️ Caixa":garcomLogado?`🧑‍🍳 ${garcomLogado.nome}`:"🧑‍🍳 Garçom"}</div>
            <div style={{fontWeight:800,fontSize:18}}>🍽️ Mapa do Salão</div>
          </div>
          {/* Faturamento e do dono. O garcom nao ve nem o olhinho: a dona
              pegou garcom olhando o numero no celular. */}
          {isDono && (
            <div style={{textAlign:"right"}}>
              <div style={{fontSize:11,opacity:0.7,display:"flex",alignItems:"center",justifyContent:"flex-end",gap:6}}>Faturamento <BotaoOlho aberto={verFat} onClick={()=>setVerFat(v=>!v)} /></div>
              <div style={{fontWeight:800,fontSize:18,color:T.amber}}>{verFat?fmtR(fat):VALOR_OCULTO}</div>
            </div>
          )}
        </div>
        <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
          <div style={{background:"rgba(255,255,255,0.15)",borderRadius:10,padding:"5px 12px"}}>
            <div style={{fontWeight:800,fontSize:14}}>{ocup}/{mesas.length}</div>
            <div style={{fontSize:10,opacity:0.8}}>ocupadas</div>
          </div>
          {alertas.length>0&&<div style={{background:"rgba(139,92,246,0.4)",borderRadius:10,padding:"5px 12px",border:"1px solid #8b5cf6"}}>
            <div style={{fontWeight:800,fontSize:14}}>⚠️ {alertas.length}</div>
            <div style={{fontSize:10,opacity:0.8}}>atenção</div>
          </div>}
          {(isDono||perfil==="caixa")&&<ChipImpressora podeReenviar={isDono} />}
          <div style={{marginLeft:"auto",display:"flex",gap:6,alignItems:"center"}}>
            {isDono&&<>
              <button onClick={()=>{
                // A mesa nova vai para o servidor como qualquer edicao: e assim
                // que ela aparece no PC do caixa e nos outros celulares.
                const comuns=mesas.filter(m=>!m.tipo);
                const n=Math.max(MESAS_BASE,...comuns.map(m=>m.id))+1;
                setMesas(p=>[...p,initMesa(n-1)]);
                onMesaEditada?.(n);
                msgSalao("✅ Mesa "+n+" adicionada!");
              }} style={{background:"rgba(255,255,255,0.2)",border:"none",color:"#fff",borderRadius:8,padding:"5px 12px",fontWeight:700,fontSize:13,cursor:"pointer"}}>+ Mesa</button>
              <button onClick={()=>{
                const comuns=mesas.filter(m=>!m.tipo);
                const u=comuns[comuns.length-1];
                if(!u||u.id<=MESAS_BASE){msgSalao(`As ${MESAS_BASE} mesas fixas não podem ser removidas.`,"#f59e0b");return;}
                if(u.status!=="livre"){msgSalao("❌ Só é possível remover mesa livre!","#ef4444");return;}
                if(onMesaRemovida) onMesaRemovida(u.id); else setMesas(p=>p.filter(m=>m.id!==u.id));
                msgSalao("Mesa "+u.id+" removida.","#f59e0b");
              }} style={{background:"rgba(255,255,255,0.1)",border:"1px solid rgba(255,255,255,0.3)",color:"rgba(255,255,255,0.8)",borderRadius:8,padding:"5px 12px",fontWeight:700,fontSize:13,cursor:"pointer"}}>− Mesa</button>
            </>}
            {!isDono&&<button onClick={()=>{if(onSairApp)onSairApp();else setPerfil(null);}} style={{background:"rgba(255,255,255,0.15)",border:"none",color:"rgba(255,255,255,0.8)",borderRadius:8,padding:"5px 10px",fontSize:12,cursor:"pointer",fontWeight:600}}>🔒 Sair</button>}
          </div>
        </div>
      </div>
      {alertas.length>0&&(
        <div style={{background:T.purpleL,borderBottom:`2px solid ${T.purple}`,padding:"8px 14px"}}>
          {alertas.map(m=>(
            <div key={m.id} style={{display:"flex",justifyContent:"space-between",fontSize:12,fontWeight:700,color:"#5b21b6",marginBottom:2}}>
              <span>{m.status==="conta"?"💳":"🔔"} Mesa {m.id} — {m.status==="conta"?"fechamento solicitado":"chamando"}{m.solicitadoPor?` por ${m.solicitadoPor}`:""}</span>
              <span>{fmtR(totMesaCompleta(m))}</span>
            </div>
          ))}
        </div>
      )}

      {/* MESAS ESPECIAIS — compactas, em linha */}
      {(()=>{
        const CORES_ESPECIAL = {
          funcionarios: {bg:"rgba(237,233,254,0.9)",border:"#7c3aed",text:"#5b21b6"},
          caixa_direto: {bg:"rgba(254,243,199,0.9)",border:"#d97706",text:"#92400e"},
        };
        const especiais = mesas.filter(m=>m.tipo);
        if(!especiais.length) return null;
        return (
          <div style={{display:"flex",gap:8,padding:"8px 14px 0"}}>
            {especiais.map(m=>{
              const cor = CORES_ESPECIAL[m.tipo]||{bg:"rgba(240,240,240,0.9)",border:"#aaa",text:"#555"};
              const totM = totMesaCompleta(m);
              const s = STATUS_MESA[m.status];
              const ativo = m.status!=="livre";
              return(
                <button key={m.id} onClick={()=>{setSel(m.id);setSelSC(0);setTelaSalao("comanda");}} style={{
                  flex:1, display:"flex", alignItems:"center", gap:8,
                  padding:"8px 12px", borderRadius:12, cursor:"pointer",
                  border:`1.5px solid ${ativo?s.c:cor.border}`,
                  background:ativo?s.bg:cor.bg,
                  boxShadow:ativo?`0 0 0 2px ${s.c}30`:"none",
                  position:"relative"
                }}>
                  {(m.status==="chamando"||m.status==="conta")&&<div style={{position:"absolute",top:-5,right:-5,width:14,height:14,background:s.c,borderRadius:"50%",fontSize:8,color:"#fff",fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center"}}>!</div>}
                  <span style={{fontSize:16}}>{m.icon}</span>
                  <div style={{textAlign:"left",flex:1,minWidth:0}}>
                    <div style={{fontWeight:700,fontSize:12,color:ativo?s.c:cor.text,whiteSpace:"nowrap"}}>{m.nome}</div>
                    <div style={{fontSize:10,color:ativo?s.c:cor.text,opacity:0.75}}>
                      {ativo?`${fmtR(totM)}${m.abertura?" · ⏱️"+tempoAberto(m.abertura):""}` : "Livre"}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        );
      })()}

      {/* MESAS COMUNS */}
      <div style={{padding:"10px 14px 0"}}>
        <div style={{fontSize:10,fontWeight:700,color:"rgba(255,255,255,0.5)",textTransform:"uppercase",letterSpacing:1,marginBottom:6}}>Mesas</div>
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:10,padding:"0 14px 14px"}}>
        {mesas.filter(m=>!m.tipo).map(m=>{
          const s=STATUS_MESA[m.status];
          const totM=totMesaCompleta(m);
          const nomeCliente = (m.subComandas||[]).map(sc=>sc.cliente).filter(Boolean).join(", ");
          return(
            <div key={m.id} onClick={()=>{setSel(m.id);setTelaSalao("comanda");}} style={{background:"#fff",borderRadius:14,padding:"10px 8px",textAlign:"center",cursor:"pointer",border:`2px solid ${m.status==="livre"?"#e8e8e8":s.c}`,boxShadow:m.status==="chamando"||m.status==="conta"?`0 0 0 2px ${s.c}`:"0 2px 8px rgba(0,0,0,0.07)",position:"relative"}}>
              {(m.status==="chamando"||m.status==="conta")&&<div style={{position:"absolute",top:-6,right:-6,width:16,height:16,background:s.c,borderRadius:"50%",fontSize:8,color:"#fff",fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center"}}>!</div>}
              <div style={{fontSize:20}}>{s.e}</div>
              <div style={{fontWeight:800,fontSize:16,color:"#1a1a1a"}}>{m.id}</div>
              <div style={{fontSize:8,background:s.bg,color:s.c,borderRadius:10,padding:"1px 5px",marginTop:3,fontWeight:700,display:"inline-block"}}>{s.l}</div>
              {m.status!=="livre"&&<div style={{fontSize:11,fontWeight:800,color:"#7b1a0a",marginTop:3}}>{fmtR(totM)}</div>}
              {m.status!=="livre"&&(m.subComandas||[]).length>1&&<div style={{fontSize:9,color:"#8b5cf6",fontWeight:700,marginTop:1}}>{(m.subComandas||[]).length} comandas</div>}
              {m.status!=="livre"&&m.abertura&&<div style={{fontSize:9,color:((Date.now()-new Date(m.abertura))/60000)>90?"#ef4444":"#aaa",marginTop:1}}>⏱️{tempoAberto(m.abertura)}</div>}
              {nomeCliente&&<div style={{fontSize:9,color:"#888",marginTop:1,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{nomeCliente}</div>}
            </div>
          );
        })}
      </div>
      <div style={{display:"flex",gap:10,flexWrap:"wrap",padding:"0 14px 14px"}}>
        {Object.entries(STATUS_MESA).map(([k,v])=>(
          <div key={k} style={{display:"flex",alignItems:"center",gap:4,fontSize:10,color:"#666"}}>
            <div style={{width:10,height:10,borderRadius:"50%",background:v.c}}/>{v.l}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── ABA WHATSAPP ──────────────────────────────────────────────
function WhatsAppConexao({ conexao, backendUrl }) {
  const [qrCode, setQrCode] = useState(null);
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [desconectando, setDesconectando] = useState(false);
  const [msgQR, setMsgQR] = useState(null);
  const [statusIA, setStatusIA] = useState(null);
  const [infoWA, setInfoWA] = useState(null);   // motivo da queda e se ha sessao guardada

  async function carregarStatus() {
    try {
      const r = await authFetch(backendUrl +"/health");
      const d = await r.json();
      setStatus(d);
    } catch {}
    // Motivo da falha da IA: o dono precisa ver isso sem abrir log do servidor
    try {
      const r2 = await authFetch(backendUrl + "/ia/status");
      if (r2.ok) setStatusIA(await r2.json());
    } catch {}
    // Por que o WhatsApp caiu: sem isso a tela so dizia "desconectado"
    try {
      const r3 = await authFetch(backendUrl + "/whatsapp/status");
      if (r3.ok) setInfoWA(await r3.json());
    } catch {}
  }

  // O backend so guarda o QR enquanto a conexao esta viva. Entre uma tentativa
  // e outra ele fica nulo — e a tela ficava vazia sem explicar nada.
  async function buscarQR() {
    try {
      const r = await authFetch(backendUrl + "/whatsapp/qr");
      if (!r.ok) return null;
      return await r.json();   // { status, qr, motivo, temSessao }
    } catch { return null; }
  }

  async function carregarQR() {
    setLoading(true); setMsgQR(null);
    const d = await buscarQR();
    setLoading(false);
    if (d?.qr) setQrCode(d.qr);
    else await gerarNovoQR();   // nao tinha QR guardado: pede um novo
  }

  // Forca uma conexao nova. Depois de 10 tentativas sem ninguem escanear, o
  // Baileys desistia e o QR so voltava reiniciando o servidor.
  // limparSessao: arquiva a sessao antiga. Enquanto ela existe e esta morta,
  // o WhatsApp tenta restaurar e NUNCA emite QR — era o caso do QR que nunca
  // aparecia. Primeiro tentamos sem limpar; se nao vier, limpamos e repetimos.
  async function gerarNovoQR(limparSessao = false) {
    setLoading(true); setQrCode(null);
    setMsgQR(limparSessao ? "Limpando a sessao antiga e gerando um QR novo..." : "Gerando QR Code, aguarde...");
    try {
      const r = await authFetch(backendUrl + "/whatsapp/reconectar", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limparSessao }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        // 404 = servidor ainda sem a rota, ou seja, backend nao atualizado
        setMsgQR(d.erro || (r.status === 404
          ? "O servidor ainda esta na versao antiga. Rode o deploy no backend."
          : "Nao foi possivel gerar o QR Code (erro " + r.status + ")."));
        setLoading(false); return;
      }
    } catch {
      setMsgQR("Erro de conexao com o servidor."); setLoading(false); return;
    }
    // O QR leva alguns segundos para nascer — consulta ate aparecer
    let ultimo = null;
    for (let i = 0; i < 12; i++) {
      await new Promise(r => setTimeout(r, 1500));
      ultimo = await buscarQR();
      if (ultimo?.qr) { setQrCode(ultimo.qr); setMsgQR(null); setLoading(false); carregarStatus(); return; }
    }
    // Nao veio e ainda existe sessao guardada: e ela que esta segurando o QR
    if (!limparSessao && ultimo?.temSessao) return gerarNovoQR(true);
    setMsgQR(limparSessao
      ? "O QR Code nao apareceu nem depois de limpar a sessao. Veja se o servidor esta no ar e tente de novo."
      : "O QR Code nao apareceu. Tente de novo em alguns segundos.");
    setLoading(false);
    carregarStatus();
  }

  async function desconectar() {
    if (!window.confirm("Desconectar o WhatsApp atual? Você precisará escanear o QR Code de novo para reconectar.")) return;
    setDesconectando(true);
    try {
      const r = await authFetch(backendUrl +"/whatsapp/logout", { method: "POST" });
      if (!r.ok) {
        const erro = await r.json().catch(()=>({erro:"Erro desconhecido"}));
        alert("Erro ao desconectar: " + (erro.erro || "tente novamente"));
        setDesconectando(false);
        return;
      }
      setQrCode(null);
      setStatus(null);
      setTimeout(carregarStatus, 3000);
    } catch (e) {
      alert("Erro ao desconectar: " + (e.message || "verifique a conexão"));
    }
    setDesconectando(false);
  }

  // ⚠️ Era useState (bug) — trocado para useEffect com polling de status a cada 10s
  useEffect(() => {
    carregarStatus();
    const t = setInterval(carregarStatus, 10000);
    return () => clearInterval(t);
  }, []);

  // Conectado = status real do backend (status.whatsapp === "connected")
  // Não usa "conexao" (que se refere à conexão com o backend, não com o WhatsApp)
  const conectado = status?.whatsapp === "connected";
  const esperandoQR = status?.whatsapp === "qr";

  return (
    <div style={{ padding: "20px", maxWidth: 500, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>

      {/* Status card */}
      <div style={{ background: T.white, borderRadius: T.radius, padding: "20px", boxShadow: T.shadow, border: `1px solid ${T.grayL}` }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: T.gray, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 16 }}>Status da Conexão</div>
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          <div style={{ width: 52, height: 52, borderRadius: T.radius, background: conectado ? T.greenL : T.wineL, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 26, border: `1px solid ${conectado ? T.green+"30" : T.wine+"30"}` }}>
            {conectado ? "✅" : "📵"}
          </div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 16, color: T.dark }}>
              {conectado ? "WhatsApp Conectado" : esperandoQR ? "Aguardando pareamento" : "WhatsApp Desconectado"}
            </div>
            <div style={{ fontSize: 13, color: T.gray, marginTop: 3 }}>
              {conectado ? "Bot respondendo normalmente" : esperandoQR ? "QR Code disponível — escaneie no WhatsApp" : (infoWA?.motivo || "Carregando status...")}
            </div>
            {!conectado && !esperandoQR && infoWA?.temSessao && (
              <div style={{ fontSize: 12, color: T.amber, marginTop: 4 }}>
                Há uma sessão antiga guardada. Se o QR não aparecer, o botão abaixo limpa ela sozinho.
              </div>
            )}
          </div>
        </div>
        {status && (
          <div style={{ marginTop: 14, paddingTop: 14, borderTop: `1px solid ${T.grayL}`, display: "flex", gap: 16, fontSize: 12, color: T.gray }}>
            <span>📦 {status.pedidos || 0} pedidos</span>
            <span>🗄️ Base de Dados: {status.mongodb || "—"}</span>
            <span>⏱️ {status.uptime || "—"}</span>
          </div>
        )}
      </div>

      {/* IA fora do ar — sem isso o dono so descobre pelo cliente reclamando */}
      {statusIA && !statusIA.ok && statusIA.ultimaFalha && (
        <div style={{ background: "#fee2e2", border: `1px solid ${T.red}`, borderRadius: T.radius, padding: "16px 20px" }}>
          <div style={{ fontWeight: 700, fontSize: 15, color: "#991b1b" }}>🤖 O robô não está conseguindo responder</div>
          <div style={{ fontSize: 13, color: "#991b1b", marginTop: 8, lineHeight: 1.6 }}>
            {statusIA.ultimaFalha.mensagem}
          </div>
          <div style={{ fontSize: 11, color: "#b91c1c", marginTop: 8 }}>
            Modelo: {statusIA.modelo} · última falha às{" "}
            {new Date(statusIA.ultimaFalha.quando).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}
          </div>
          <div style={{ fontSize: 12, color: "#7f1d1d", marginTop: 10, lineHeight: 1.6 }}>
            Enquanto isso o cliente recebe <em>"tive uma instabilidade, pode mandar de novo"</em>.
            O salão e as comandas continuam funcionando normalmente.
          </div>
        </div>
      )}

      {/* "ok" so quer dizer que a ultima chamada a IA nao falhou. Com o
          WhatsApp desligado o robo nao responde ninguem, e a tela dizia
          "respondendo normalmente" mesmo assim. */}
      {statusIA && statusIA.ok && statusIA.temChave === false && (
        <div style={{ background: T.amberL, border: `1px solid ${T.amber}30`, borderRadius: T.radius, padding: "12px 20px", fontSize: 13, color: "#92400e" }}>
          🤖 Robô sem chave da IA configurada no servidor: ele não consegue responder.
        </div>
      )}
      {statusIA && statusIA.ok && statusIA.temChave !== false && !conectado && (
        <div style={{ background: T.amberL, border: `1px solid ${T.amber}30`, borderRadius: T.radius, padding: "12px 20px", fontSize: 13, color: "#92400e" }}>
          🤖 Robô parado: ele só responde com o WhatsApp conectado · modelo {statusIA.modelo}
        </div>
      )}
      {statusIA && statusIA.ok && statusIA.temChave !== false && conectado && (
        <div style={{ background: T.greenL, border: `1px solid ${T.green}30`, borderRadius: T.radius, padding: "12px 20px", fontSize: 13, color: "#065f46" }}>
          🤖 Robô respondendo normalmente · modelo {statusIA.modelo}
        </div>
      )}

      {/* QR Code card */}
      {!conectado && (
        <div style={{ background: T.white, borderRadius: T.radius, padding: "20px", boxShadow: T.shadow, border: `1px solid ${T.grayL}`, textAlign: "center" }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: T.gray, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 16 }}>Conectar WhatsApp</div>
          {qrCode && qrCode !== "conectado" ? (
            <>
              <img src={qrCode} alt="QR Code WhatsApp" style={{ width: 220, height: 220, borderRadius: T.radiusS, border: `1px solid ${T.grayL}` }} />
              <div style={{ fontSize: 12, color: T.gray, marginTop: 12 }}>
                Abra o WhatsApp → <strong>Aparelhos conectados</strong> → <strong>Conectar aparelho</strong>
              </div>
              <div style={{ fontSize: 11, color: T.amber, marginTop: 6, fontWeight: 600 }}>⏱️ QR Code expira em ~60 segundos</div>
              <button onClick={gerarNovoQR} disabled={loading} style={{ marginTop: 12, background: T.grayLL, border: `1px solid ${T.grayL}`, color: T.gray, borderRadius: T.radiusS, padding: "8px 16px", fontWeight: 600, fontSize: 13, cursor: "pointer", opacity: loading ? 0.6 : 1 }}>
                {loading ? "⏳ Gerando..." : "🔄 Gerar novo QR Code"}
              </button>
            </>
          ) : (
            <>
              <button onClick={carregarQR} disabled={loading} style={{ background: `linear-gradient(135deg,${T.wineD},${T.wine})`, color: T.white, border: "none", borderRadius: T.radius, padding: "14px 28px", fontWeight: 700, fontSize: 15, cursor: "pointer", opacity: loading ? 0.7 : 1 }}>
                {loading ? "⏳ Gerando QR Code..." : "📱 Mostrar QR Code"}
              </button>
              {msgQR && <div style={{ fontSize: 12, color: T.gray, marginTop: 12, lineHeight: 1.5 }}>{msgQR}</div>}
            </>
          )}
        </div>
      )}

      {/* Desconectar */}
      {conectado && (
        <div style={{ background: T.white, borderRadius: T.radius, padding: "16px 20px", boxShadow: T.shadow, border: `1px solid ${T.grayL}` }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: T.gray, marginBottom: 8 }}>Trocar número</div>
          <div style={{ fontSize: 12, color: T.gray, marginBottom: 12 }}>Desconecte para escanear com outro número do WhatsApp.</div>
          <button onClick={desconectar} disabled={desconectando} style={{ background: T.wineL, color: T.wine, border: `1px solid ${T.wine}30`, borderRadius: T.radiusS, padding: "9px 18px", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>
            {desconectando ? "⏳ Desconectando..." : "🔌 Desconectar WhatsApp"}
          </button>
        </div>
      )}

      <button onClick={carregarStatus} style={{ background: "none", border: "none", color: T.gray, fontSize: 13, cursor: "pointer", padding: "4px 0" }}>↻ Atualizar status</button>
    </div>
  );
}

// ── PAINEL PRINCIPAL ──────────────────────────────────────────
export default function PainelPedidos({ abrirSalao, onSair, garcomLogado }) {
  const [pedidos, setPedidos] = useState([]);
  const [cardapio, setCardapio] = useState([]);
  const [cupons, setCupons] = useState([]);
  const [avaliacoes, setAvaliacoes] = useState([]);
  const [garcons, setGarcons] = useState([]);
  // Todos abrem no Salão (pedido da dona, 15/10/2026). Pedido novo do delivery
  // continua tocando o som e aparece no número do botão "Pedidos".
  const [aba, setAba] = useState("salao");
  const [verFaturamento, setVerFaturamento] = useState(false);   // olhinho do cabecalho
  const [maisAberto, setMaisAberto] = useState(false);
  const [expanded, setExpanded] = useState(null);
  const [filtro, setFiltro] = useState("todos");
  const [verFechados, setVerFechados] = useState(false);   // pedidos de caixas ja fechados
  const [atualizando, setAtualizando] = useState({});
  const [conexao, setConexao] = useState("offline");
  const [ultimaAtt, setUltimaAtt] = useState(null);
  const [config, setConfig] = useState(DEFAULT_CONFIG);
  const [statusLoja, setStatusLoja] = useState({ aberto: true, proximaAbertura: "—" });
  const [, setTick] = useState(0);
  const [perfilSalao, setPerfilSalao] = useState(abrirSalao || null); // persiste entre trocas de aba
  const [mesasSalao, setMesasSalao] = useState(() => {
    try {
      const lastDay = localStorage.getItem("imperio_mesas_dia");
      const hoje = diaOperacional();
      const regulares = Array.from({length:MESAS_BASE},(_,i)=>initMesa(i));
      if (lastDay !== hoje) {
        localStorage.setItem("imperio_mesas_dia", hoje);
        return [...MESAS_ESPECIAIS_BASE, ...regulares];
      }
      const saved = localStorage.getItem("imperio_mesas_salao");
      if (!saved) return [...MESAS_ESPECIAIS_BASE, ...regulares];
      const parsed = JSON.parse(saved).map(migrarMesa);   // migrarMesa devolve o tipo das especiais
      // Uma especial de cada tipo (se houver repetida, fica a que tem movimento)
      // e as comuns sem id repetido: o cache pode vir sujo de versoes antigas.
      const especiais = MESAS_ESPECIAIS_BASE.map(base =>
        parsed.filter(m => m.tipo === base.tipo).sort((a, b) => (a.status === "livre") - (b.status === "livre"))[0] || base
      );
      const vistos = new Set();
      const comuns = parsed.filter(m => !m.tipo && !vistos.has(m.id) && vistos.add(m.id));
      return [...especiais, ...comuns];
    } catch { return [...MESAS_ESPECIAIS_BASE, ...Array.from({length:MESAS_BASE},(_,i)=>initMesa(i))]; }
  });
  // No app do garcom (login 5678) as vendas e o faturamento NAO existem:
  // nem em memoria, nem no localStorage do celular. Limpa o que uma versao
  // anterior possa ter deixado la.
  const semFaturamento = !!abrirSalao;
  if (semFaturamento) {
    try {
      ["imperio_historico_salao", "imperio_faturado_salao", "imperio_historico_dia", "imperio_faturado_dia"]
        .forEach(k => localStorage.removeItem(k));
    } catch {}
  }
  const [historicoSalao, setHistoricoSalao] = useState(() => {
    if (semFaturamento) return [];
    try {
      // Sem virada automatica: o periodo vai ate alguem fechar o caixa. Isto
      // aqui e so cache para a tela nao abrir vazia — o servidor corrige em
      // seguida com as vendas do periodo aberto.
      const saved = localStorage.getItem("imperio_historico_salao");
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });

  const [faturadoSalao, setFaturadoSalao] = useState(() => {
    if (semFaturamento) return 0;
    try {
      // Idem: cache do periodo aberto, nao um contador que zera na virada
      return parseFloat(localStorage.getItem("imperio_faturado_salao") || "0");
    } catch { return 0; }
  }); // persiste entre recargas, zera automaticamente a cada novo dia
  const [selSalao, setSelSalao] = useState(null); // mesa selecionada — persiste
  const [telaSalao, setTelaSalaoGlobal] = useState("mapa"); // tela atual — persiste
  const ant = useRef(new Set());
  // Pedidos sendo editados — polling não deve sobrescrevê-los
  const pedidosEditando = useRef(new Set());
  const actx = useRef(null);

  const tocarSom = useCallback(() => {
    try {
      const somAtivo = localStorage.getItem("imperio_som_pedido") !== "off";
      if (!somAtivo) return;
      if (!actx.current) actx.current = new (window.AudioContext || window.webkitAudioContext)();
      const ctx = actx.current;
      // Som de "campainha" — toca 3 vezes uma sequência de 2 notas (mais perceptível)
      const tocarNota = (freq, start, dur, vol = 0.35) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.frequency.setValueAtTime(freq, ctx.currentTime + start);
        gain.gain.setValueAtTime(vol, ctx.currentTime + start);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + dur);
        osc.start(ctx.currentTime + start);
        osc.stop(ctx.currentTime + start + dur);
      };
      // 3 ciclos de "ding-dong" (880Hz → 660Hz)
      for (let i = 0; i < 3; i++) {
        const offset = i * 0.6;
        tocarNota(880, offset, 0.25);
        tocarNota(660, offset + 0.25, 0.35);
      }
    } catch (e) { console.warn("Som falhou:", e); }
  }, []);

  // Notificação push do navegador
  const notificarPush = useCallback((pedido) => {
    try {
      const notifAtivo = localStorage.getItem("imperio_notif_push") !== "off";
      if (!notifAtivo) return;
      if (!("Notification" in window)) return;
      if (Notification.permission !== "granted") return;
      const total = totalPedido(pedido, Number(config?.taxaEntrega) || TAXA_ENTREGA_PADRAO);
      const corpo = `${pedido.cliente || "Cliente"} — ${fmtBR(total)}\n📍 ${pedido.endereco || ""}`;
      const n = new Notification(`🔔 Novo pedido #${pedido.id}`, {
        body: corpo,
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        tag: `pedido-${pedido.id}`,
        requireInteraction: false,
        silent: false,
      });
      n.onclick = () => { window.focus(); n.close(); };
      setTimeout(() => n.close(), 12000);
    } catch (e) { console.warn("Notificação falhou:", e); }
  }, [config?.taxaEntrega]); // sem essa dep, capturava a taxa inicial (stale closure)

  // Solicita permissão de notificação ao carregar (silenciosamente falha se navegador não suporta)
  useEffect(() => {
    try {
      if (!("Notification" in window)) return;
      if (typeof Notification.requestPermission !== "function") return;
      if (Notification.permission !== "default") return;
      Notification.requestPermission().catch(() => {});
    } catch {}
  }, []);

  // Sincroniza o historico do salao com o servidor (fonte da verdade).
  // O localStorage passa a ser apenas cache offline/otimista.
  const sincronizarSalao = useCallback(async () => {
    if (semFaturamento) return;   // o servidor tambem recusa, mas nem pede
    try {
      const r = await authFetch(BACKEND_URL + "/vendas-salao");
      if (!r.ok) return;
      const vendasServidor = await r.json();
      if (!Array.isArray(vendasServidor)) return;
      setHistoricoSalao(prev => mesclarVendasServidor(prev, vendasServidor));
      const totalServidor = vendasServidor.reduce((s, v) => s + (Number(v.total) || 0), 0);
      setFaturadoSalao(totalServidor);
    } catch (e) { console.warn("Falha ao sincronizar vendas do salao:", e.message); }
  }, []);

  useEffect(() => {
    sincronizarSalao();
    const t = setInterval(sincronizarSalao, 60000); // 1min: vendas nao mudam tao rapido
    return () => clearInterval(t);
  }, [sincronizarSalao]);

  // Desde quando o caixa esta aberto. Vale para a aba Pedidos (o que ja foi
  // para um caixa fechado sai da lista de trabalho), para o "Faturamento
  // hoje" e para a tela de Fechamento — todos com o mesmo corte.
  const [periodoCaixa, setPeriodoCaixa] = useState(null);
  const lerPeriodoCaixa = useCallback(async () => {
    if (semFaturamento) return;
    try {
      const r = await authFetch(BACKEND_URL + "/caixa/periodo");
      if (r.ok) setPeriodoCaixa(await r.json());
    } catch {}
  }, []);
  useEffect(() => {
    lerPeriodoCaixa();
    const t = setInterval(lerPeriodoCaixa, 30000);
    return () => clearInterval(t);
  }, [lerPeriodoCaixa]);
  const inicioCaixa = periodoCaixa?.inicio ? new Date(periodoCaixa.inicio) : inicioDoExpediente();
  const aoFecharCaixa = useCallback(() => { sincronizarSalao(); lerPeriodoCaixa(); }, [sincronizarSalao, lerPeriodoCaixa]);

  // ── SINCRONIZAÇÃO DAS MESAS ENTRE APARELHOS ─────────────────
  // O servidor guarda o estado da mesa; cada aparelho puxa e empurra.
  //
  // A regra que sustenta tudo: este aparelho só envia mesa que o USUÁRIO
  // daqui alterou. "Diferente do servidor" não é o mesmo que "eu mudei" —
  // um aparelho que abre o app com localStorage de ontem tem 18 mesas
  // diferentes do servidor, e se empurrar isso apaga o que o garçom acabou
  // de lançar. Por isso a marcação vem do upd() da tela, não de comparar JSON.
  const versaoMesa   = useRef({});          // mesaId -> versao conhecida do servidor
  const enviadoMesa  = useRef({});          // mesaId -> JSON ja aceito pelo servidor
  const sujasMesa    = useRef(new Set());   // mesas alteradas AQUI, ainda nao enviadas
  const enviandoMesa = useRef(new Set());   // envio em voo, para o merge nao atropelar
  const mesasRef     = useRef(mesasSalao);  // estado atual sem depender de closure
  const syncMesasPronto = useRef(false);
  const [conflitoMesa, setConflitoMesa] = useState(null);

  useEffect(() => { mesasRef.current = mesasSalao; }, [mesasSalao]);

  // Chamado pela tela do salão a cada edição. É o único jeito de uma mesa
  // entrar na fila de envio.
  const marcarMesaEditada = useCallback((id) => { sujasMesa.current.add(id); }, []);
  const removidasMesa = useRef(new Set());   // extras removidas AQUI, ate o servidor confirmar
  // Mesa acabou de ser fechada pelo servidor: por alguns segundos, ignora
  // resposta de consulta atrasada (anterior ao fechamento) que traria a mesa
  // ocupada de volta.
  const protegidasMesa = useRef({});   // mesaId -> { versao, ate }
  const aplicarMesaAutoritativa = useCallback((id, versao, dados) => {
    versaoMesa.current[id] = versao;
    enviadoMesa.current[id] = JSON.stringify(dados);
    sujasMesa.current.delete(id);
    protegidasMesa.current[id] = { versao, ate: Date.now() + 15000 };
    setMesasSalao(prev => prev.map(m => m.id === id ? migrarMesa(dados) : m));
  }, []);

  // Troca de mesa: o servidor muda as duas de uma vez. Antes espera sair o
  // que este aparelho ainda nao enviou dessas mesas — senao o ultimo item
  // lancado ficaria para tras na mesa velha.
  const transferirMesa = useCallback(async (origemId, destinoId, scIds) => {
    const pendente = () => [origemId, destinoId].some(id => sujasMesa.current.has(id) || enviandoMesa.current.has(id));
    for (let i = 0; i < 40 && pendente(); i++) await new Promise(r => setTimeout(r, 150));
    if (pendente()) throw new Error("Sem conexão com o servidor agora. Tente de novo em instantes.");
    let r;
    try {
      r = await authFetch(BACKEND_URL + "/mesas/" + origemId + "/transferir", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destino: destinoId, scIds: scIds?.length ? scIds : undefined, versao: versaoMesa.current[origemId], versaoDestino: versaoMesa.current[destinoId] ?? null }),
      });
    } catch { throw new Error("Sem conexão com o servidor. Nada foi trocado."); }
    const d = await r.json().catch(() => ({}));
    // Certo ou recusado, o servidor devolve como as mesas estao: a tela passa a mostrar isso
    if (d.origem) aplicarMesaAutoritativa(origemId, d.origem.versao, d.origem.dados);
    if (d.destino) aplicarMesaAutoritativa(destinoId, d.destino.versao, d.destino.dados);
    if (r.status === 404) throw new Error("O servidor ainda não tem a troca de mesa. Atualize o servidor (git pull na VPS).");
    if (!r.ok) throw new Error(d.erro || "Não foi possível trocar de mesa.");
    return d;
  }, [aplicarMesaAutoritativa]);

  // Remover mesa extra: some daqui e do servidor; os outros aparelhos
  // deixam de ve-la no proximo poll.
  const removerMesaExtra = useCallback(async (id) => {
    removidasMesa.current.add(id);
    sujasMesa.current.delete(id);
    delete versaoMesa.current[id];
    delete enviadoMesa.current[id];
    setMesasSalao(prev => prev.filter(m => m.id !== id));
    try { await authFetch(BACKEND_URL + "/mesas/" + id, { method: "DELETE" }); } catch {}
    // Um poll que saiu antes do DELETE ainda pode trazer a mesa: segura um pouco
    setTimeout(() => removidasMesa.current.delete(id), 15000);
  }, []);

  const aplicarMesasDoServidor = useCallback((lista) => {
    if (!lista?.length) return;

    // Decide ANTES do setMesasSalao: o atualizador do React precisa ser puro.
    // Mexer nas refs lá dentro fazia a segunda chamada do React ver tudo como
    // "já aplicado" e descartar a atualização inteira.
    const aplicar = [];
    for (const remota of lista) {
      const prot = protegidasMesa.current[remota.mesaId];
      if (prot && Date.now() < prot.ate && remota.versao < prot.versao) continue;
      // Não atropela mesa que este aparelho mexeu e ainda não sincronizou
      if (sujasMesa.current.has(remota.mesaId)) continue;
      if (enviandoMesa.current.has(remota.mesaId)) continue;
      if (versaoMesa.current[remota.mesaId] === remota.versao) continue;
      aplicar.push(remota);
    }
    // Mesa extra criada em OUTRO aparelho: nao existe aqui ainda, entra.
    // Antes o merge so atualizava mesa que este aparelho ja conhecia, e a
    // mesa 17 aberta pelo garcom nunca aparecia no PC do caixa.
    const locais = new Set(mesasRef.current.map(m => m.id));
    const novas = lista.filter(r => !r.dados?.tipo && !locais.has(r.mesaId) && !removidasMesa.current.has(r.mesaId));
    // Mesa extra que sumiu do servidor (removida em outro aparelho): sai daqui.
    const noServidor = new Set(lista.map(r => r.mesaId));
    const sumidas = new Set(mesasRef.current
      .filter(m => !m.tipo && m.id > MESAS_BASE && !noServidor.has(m.id) && !sujasMesa.current.has(m.id) && !enviandoMesa.current.has(m.id))
      .map(m => m.id));
    if (!aplicar.length && !novas.length && !sumidas.size) return;

    for (const r of [...aplicar, ...novas]) {
      versaoMesa.current[r.mesaId] = r.versao;
      enviadoMesa.current[r.mesaId] = JSON.stringify(r.dados);
    }
    for (const id of sumidas) { delete versaoMesa.current[id]; delete enviadoMesa.current[id]; }
    setMesasSalao(prev => {
      const base = prev
        .filter(local => !sumidas.has(local.id))
        .map(local => { const r = aplicar.find(x => x.mesaId === local.id); return r ? migrarMesa(r.dados) : local; });
      const extras = novas.filter(r => !base.some(m => m.id === r.mesaId)).map(r => migrarMesa(r.dados));
      if (!extras.length) return base;
      // Especiais primeiro, depois as comuns por numero
      const comuns = [...base.filter(m => !m.tipo), ...extras].sort((a, b) => a.id - b.id);
      return [...base.filter(m => m.tipo), ...comuns];
    });
  }, []);

  // Saude da sincronizacao, para o aviso na tela (ver SaudeSyncMesas)
  const ultimoPullOk  = useRef(Date.now());
  const ultimoEnvioOk = useRef(Date.now());
  const pendenteDesde = useRef(null);

  // Puxa o salão do servidor
  useEffect(() => {
    let vivo = true;
    async function puxar() {
      try {
        const r = await fetchComPrazo(BACKEND_URL + "/mesas", {}, PRAZO_SYNC_MS);
        if (!r.ok || !vivo) return;
        const d = await r.json();
        aplicarMesasDoServidor(d.mesas);
        syncMesasPronto.current = true;
        ultimoPullOk.current = Date.now();
      } catch { /* sem rede: segue com o que tem em memoria */ }
    }
    puxar();
    const t = setInterval(puxar, 5000);
    return () => { vivo = false; clearInterval(t); };
  }, [aplicarMesasDoServidor]);

  // Empurra o que foi alterado aqui. Roda em intervalo e lê o estado por ref:
  // efeito preso a [mesasSalao] capturava um retrato antigo e chegava a mandar
  // a mesa vazia do cache por cima do pedido que o servidor ja tinha.
  useEffect(() => {
    let vivo = true;
    let ocupado = false;

    async function empurrar() {
      if (!vivo || ocupado || !syncMesasPronto.current) return;
      if (!sujasMesa.current.size) return;
      ocupado = true;
      try {
        for (const id of [...sujasMesa.current]) {
          const mesa = mesasRef.current.find(m => m.id === id);
          if (!mesa) { sujasMesa.current.delete(id); continue; }

          const atual = JSON.stringify(mesa);
          if (enviadoMesa.current[id] === atual) { sujasMesa.current.delete(id); continue; }

          sujasMesa.current.delete(id);
          enviandoMesa.current.add(id);
          try {
            // Com prazo: um envio que trava (a internet cai sem dar erro)
            // segurava a fila inteira deste aparelho. A mesa 16 de 28/11 ficou
            // 35 min so no aparelho que lancou, sem aparecer nos outros.
            const r = await fetchComPrazo(BACKEND_URL + "/mesas/" + id, {
              method: "PUT", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ dados: mesa, versao: versaoMesa.current[id] }),
            }, PRAZO_SYNC_MS);
            const d = await r.json().catch(() => ({}));

            if (r.status === 409) {
              // Outro aparelho passou na frente. Antes a versao do servidor
              // substituia a daqui e o que foi lancado aqui sumia; agora junta.
              const base = (() => { try { return JSON.parse(enviadoMesa.current[id] || "null"); } catch { return null; } })();
              versaoMesa.current[id] = d.versao;
              ultimoEnvioOk.current = Date.now();   // o servidor respondeu: a conexao esta viva
              if (d.dados) {
                const remota = migrarMesa(d.dados);
                const agoraAqui = mesasRef.current.find(m => m.id === id) || mesa;
                const juntada = migrarMesa(mesclarMesa(base, agoraAqui, remota));
                enviadoMesa.current[id] = JSON.stringify(d.dados);
                const mudouAlgo = JSON.stringify(juntada) !== JSON.stringify(remota);
                mesasRef.current = mesasRef.current.map(x => x.id === id ? juntada : x);
                setMesasSalao(prev => prev.map(x => x.id === id ? juntada : x));
                // O que foi lancado aqui volta para a fila, agora sobre a versao nova
                if (mudouAlgo) sujasMesa.current.add(id);
                setConflitoMesa({ mesa: id, porQuem: d.porQuem || "outro aparelho", juntou: mudouAlgo });
                setTimeout(() => setConflitoMesa(null), 6000);
              } else {
                sujasMesa.current.add(id);   // sem o estado do servidor: tenta de novo
              }
            } else if (r.ok) {
              versaoMesa.current[id] = d.versao;
              enviadoMesa.current[id] = atual;
              ultimoEnvioOk.current = Date.now();
            } else {
              sujasMesa.current.add(id);   // erro do servidor: tenta de novo
            }
          } catch {
            sujasMesa.current.add(id);     // sem rede: tenta de novo
          }
          enviandoMesa.current.delete(id);
        }
      } finally { ocupado = false; }
    }

    const t = setInterval(empurrar, 1200);
    return () => { vivo = false; clearInterval(t); };
  }, []);

  // Aviso fixo quando este aparelho nao consegue falar com o servidor: o que
  // se lanca aqui nao aparece nos outros. Confere a cada 2 s, sem re-render
  // se nada mudou.
  const [saudeSync, setSaudeSync] = useState(null);   // null | { tipo, desde }
  useEffect(() => {
    const t = setInterval(() => {
      const agora = Date.now();
      const temPendente = sujasMesa.current.size > 0 || enviandoMesa.current.size > 0;
      if (!temPendente) pendenteDesde.current = null;
      else if (!pendenteDesde.current) pendenteDesde.current = agora;
      let novo = null;
      if (pendenteDesde.current && agora - pendenteDesde.current > ALERTA_SYNC_MS && agora - ultimoEnvioOk.current > ALERTA_SYNC_MS) {
        novo = { tipo: "envio", desde: Math.max(pendenteDesde.current, ultimoEnvioOk.current) };
      } else if (agora - ultimoPullOk.current > ALERTA_SYNC_MS + 10000) {
        novo = { tipo: "recebimento", desde: ultimoPullOk.current };
      }
      setSaudeSync(atual => (atual?.tipo === novo?.tipo && atual?.desde === novo?.desde ? atual : novo));
    }, 2000);
    return () => clearInterval(t);
  }, []);

  // Reconexão automática da impressora Bluetooth
  // - Tenta 1x ao carregar (após 1.5s)
  // - Tenta a cada 30s enquanto estiver desconectada (e tem dispositivo salvo)
  // - O bluetoothPrinter.js também reage a visibilitychange/focus internamente
  useEffect(() => {
    if (!impressora.isSupported()) return;

    let cancelado = false;
    const tentar = () => {
      if (cancelado) return;
      // Confere a cada vez: a impressora pode ter sido pareada depois
      if (impressora.isConnected() || !impressora.temDispositivoSalvo()) return;
      impressora.reconectarAuto().then(r => {
        if (!cancelado && r?.conectada) console.log("🖨️ Impressora reconectada:", r.nome);
      }).catch(() => {});
    };

    // Primeira tentativa rápida (1.5s)
    const t1 = setTimeout(tentar, 1500);
    // Tentativas periódicas a cada 30s
    const interval = setInterval(tentar, 30000);

    return () => { cancelado = true; clearTimeout(t1); clearInterval(interval); };
  }, []);

  // ── ESTAÇÃO DE IMPRESSÃO ────────────────────────────────────
  // A térmica é Bluetooth e aceita um aparelho por vez — na prática fica no
  // caixa. O garçom não alcança ela, então enfileira no servidor e ESTE
  // aparelho (o que tem a impressora) puxa a fila e imprime.
  useEffect(() => {
    let parar = false;
    let rodando = false;   // impede dois ciclos sobrepostos numa impressão lenta
    let ultimaReconexao = 0;

    async function ciclo() {
      if (parar || rodando) return;
      if (!estacaoLigada() || !impressora.temDispositivoSalvo()) return;
      rodando = true;
      try {
        // So pega ticket com a impressora conectada. Antes a estacao reservava
        // com ela fora do ar e cada volta gastava uma das 3 tentativas: depois
        // de uma queda, os pedidos da cozinha eram dados como perdidos.
        if (!impressora.isConnected()) {
          if (Date.now() - ultimaReconexao < 15000) return;
          ultimaReconexao = Date.now();
          if (!(await impressora.garantirConexao())) return;
        }
        const r = await authFetch(BACKEND_URL + "/impressao/reservar", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ limite: 5 }),
        });
        if (!r.ok) return;
        const { jobs = [] } = await r.json();
        let caiu = false;
        for (const job of jobs) {
          let ok = false, erro = null, semConexao = false;
          if (parar || caiu) {
            // A impressora caiu no meio do lote: devolve o resto sem gastar tentativa
            erro = "impressora desconectada"; semConexao = true;
          } else {
            try {
              const imprimir = IMPRIMIR_AQUI[job.tipo];
              if (!imprimir) throw new Error("tipo desconhecido: " + job.tipo);
              await imprimir(job.dados);
              ok = true;
            } catch (e) {
              erro = e.message || "falha ao imprimir";
              semConexao = !!e.semConexao;
              caiu = semConexao;
              console.warn("Estacao: falha no job", job.id, erro);
            }
          }
          // Marca o resultado mesmo em erro: o servidor devolve para a fila
          // (sem contar tentativa quando o problema foi a conexao).
          await authFetch(BACKEND_URL + "/impressao/" + job.id + "/concluir", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ok, erro, semConexao }),
          }).catch(() => {});
        }
      } catch { /* servidor fora: tenta no proximo ciclo */ }
      finally { rodando = false; }
    }

    const t = setInterval(ciclo, 4000);
    const t1 = setTimeout(ciclo, 2000);
    return () => { parar = true; clearInterval(t); clearTimeout(t1); };
  }, []);

  // Mantém a tela do celular acesa (Wake Lock API)
  // Impede o sistema de suspender a aba, o que mantém Bluetooth e WhatsApp polling vivos
  useEffect(() => {
    impressora.manterAtivo(true).catch(()=>{});
    // Reativa quando a aba volta a ficar visível (Wake Lock libera ao trocar de aba)
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        impressora.manterAtivo(true).catch(()=>{});
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      impressora.manterAtivo(false).catch(()=>{});
    };
  }, []);

  const fetchAll = useCallback(async () => {
    try {
      // O app do garcom so precisa de cardapio e configuracao. Pedidos de
      // delivery (com nome, endereco e valor) sao do caixa.
      const pular = () => Promise.resolve({ ok: false, json: async () => null });
      const [rp, rc, rcu, ra, rcfg, rs, rg] = await Promise.all([
        semFaturamento ? pular() : authFetch(BACKEND_URL + "/pedidos"),
        authFetch(BACKEND_URL + "/cardapio"),
        semFaturamento ? pular() : authFetch(BACKEND_URL + "/cupons"),
        semFaturamento ? pular() : authFetch(BACKEND_URL + "/avaliacoes"),
        authFetch(BACKEND_URL + "/config"),
        authFetch(BACKEND_URL + "/config/status-loja"),
        semFaturamento ? pular() : authFetch(BACKEND_URL + "/garcons"),
      ]);
      if (rp.ok) {
        const data = await rp.json();
        const ids = new Set(data.map(p => p.id));
        const novos = [...ids].filter(id => !ant.current.has(id));
        if (novos.length > 0 && ant.current.size > 0) {
          setExpanded(novos[0]);
          tocarSom();
          // Notificação push para cada pedido novo (limite de 3 simultâneos)
          novos.slice(0, 3).forEach(id => {
            const pedido = data.find(p => p.id === id);
            if (pedido && pedido.status === "novo") notificarPush(pedido);
          });
          // Impressão automática (configurável em Config → Impressora)
          const autoImprimir = localStorage.getItem("imperio_auto_imprimir_delivery") === "on";
          if (autoImprimir && impressora.isDisponivel()) {
            for (const id of novos) {
              const pedido = data.find(p => p.id === id);
              if (pedido && pedido.status === "novo") {
                impressora.imprimirPedidoDelivery(pedido).catch(e => console.warn("Erro auto-print:", e.message));
              }
            }
          }
        }
        ant.current = ids;
        // Não sobrescreve pedidos que estão sendo editados localmente
        setPedidos(prev => {
          if (pedidosEditando.current.size === 0) return data;
          return data.map(pNovo => {
            if (pedidosEditando.current.has(pNovo.id)) {
              const pLocal = prev.find(p => p.id === pNovo.id);
              return pLocal || pNovo;
            }
            return pNovo;
          });
        });
      }
      if (rc.ok) setCardapio(await rc.json());
      if (rcu.ok) setCupons(await rcu.json());
      if (ra.ok) setAvaliacoes(await ra.json());
      if (rcfg.ok) setConfig(await rcfg.json());
      if (rs.ok) setStatusLoja(await rs.json());
      if (rg.ok) setGarcons(await rg.json());
      setConexao("online"); setUltimaAtt(new Date());
    } catch { setConexao("offline"); }
  }, [tocarSom, notificarPush]);

  useEffect(() => { fetchAll(); const t = setInterval(fetchAll, POLLING_INTERVAL); return () => clearInterval(t); }, [fetchAll]);
  useEffect(() => { const t = setInterval(() => setTick(n => n + 1), 30000); return () => clearInterval(t); }, []);

  // Persiste dados do salão no localStorage
  useEffect(() => { if (semFaturamento) return; try { localStorage.setItem("imperio_faturado_salao", String(faturadoSalao)); } catch {} }, [faturadoSalao, semFaturamento]);
  useEffect(() => { if (semFaturamento) return; try { localStorage.setItem("imperio_historico_salao", JSON.stringify(historicoSalao)); localStorage.setItem("imperio_historico_dia", diaOperacional()); } catch {} }, [historicoSalao, semFaturamento]);
  useEffect(() => { try { localStorage.setItem("imperio_mesas_salao", JSON.stringify(mesasSalao)); } catch {} }, [mesasSalao]);

  const updateStatus = async (id, novoStatus) => {
    setAtualizando(prev => ({ ...prev, [id]: true }));
    try {
      const r = await authFetch(BACKEND_URL + "/pedidos/" + id + "/status", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: novoStatus }) });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        alert("❌ Erro ao atualizar status: " + (err.erro || `código ${r.status}`));
        return;
      }
      const at = await r.json();
      setPedidos(prev => prev.map(p => p.id === id ? { ...p, status: at.status, entregueEm: at.entregueEm || p.entregueEm } : p));
    } catch {
      alert("❌ Erro de conexão ao atualizar status. Tente novamente.");
    } finally {
      setAtualizando(prev => ({ ...prev, [id]: false }));
    }
  };

  const updatePagamento = async (id, pagamento) => {
    setAtualizando(prev => ({ ...prev, [id]: true }));
    try {
      // Credito/debito vao como "cartao" + modalidade: o servidor antigo, que so
      // conhece "cartao", continua aceitando enquanto o novo nao sobe
      const corpo = ["credito", "debito"].includes(pagamento) ? { pagamento: "cartao", cartao: pagamento } : { pagamento };
      const r = await authFetch(BACKEND_URL + "/pedidos/" + id + "/pagamento", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corpo) });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        alert("❌ Erro ao marcar pagamento: " + (err.erro || `código ${r.status}`));
        return;
      }
      const at = await r.json();
      setPedidos(prev => prev.map(p => p.id === id ? { ...p, pagamento: at.pagamento, cartao: at.cartao || "" } : p));
    } catch {
      alert("❌ Erro de conexão ao marcar pagamento. Tente novamente.");
    } finally {
      setAtualizando(prev => ({ ...prev, [id]: false }));
    }
  };

  const editPedido = async (id, itens, obs) => {
    setAtualizando(prev => ({ ...prev, [id]: true }));
    pedidosEditando.current.add(id);
    try {
      const r = await authFetch(BACKEND_URL + "/pedidos/" + id, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itens, obs }),
      });
      if (!r.ok) { const err = await r.json().catch(() => ({})); alert("❌ " + (err.erro || "Erro ao editar pedido")); return; }
      const at = await r.json();
      setPedidos(prev => prev.map(p => p.id === id ? at : p));
    } catch { alert("❌ Erro de conexão ao editar pedido"); }
    finally {
      setAtualizando(prev => ({ ...prev, [id]: false }));
      pedidosEditando.current.delete(id);
    }
  };

  const saveConfig = async (novoCfg) => {
    try {
      const r = await authFetch(BACKEND_URL + "/config", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(novoCfg),
      });
      if (!r.ok) { console.error("Falha ao salvar config:", r.status); return false; }
      // Usa o que o servidor devolveu (ja validado/saneado), nao o otimista
      const salvo = await r.json().catch(() => novoCfg);
      setConfig(salvo);
      const rs = await authFetch(BACKEND_URL + "/config/status-loja");
      if (rs.ok) setStatusLoja(await rs.json());
      return true;
    } catch (e) {
      console.error("Erro de rede ao salvar config:", e.message);
      return false;
    }
  };

  // Taxa vigente vinda da config do servidor (nao mais o 5 hardcoded)
  const taxaEntrega = Number(config?.taxaEntrega);
  const taxaEntregaOk = Number.isFinite(taxaEntrega) ? taxaEntrega : TAXA_ENTREGA_PADRAO;

  // Pedido entregue ou cancelado antes do ultimo "Fechar caixa" ja foi
  // conferido: sai da lista de trabalho e fica em Relatorios e Fechamento.
  const jaFechado = p => (p.status === "entregue" || p.status === "cancelado") && momentoEntrega(p) < inicioCaixa;
  const pedidosAtivos = pedidos.filter(p => !jaFechado(p));
  const qtdFechados = pedidos.length - pedidosAtivos.length;
  const counts = Object.keys(STATUS_CONFIG).reduce((a, s) => { a[s] = pedidosAtivos.filter(p => p.status === s).length; return a; }, {});
  // Mesmo corte da tela de Fechamento: o que foi entregue neste caixa
  const totalDeliveryHoje = pedidosAtivos.filter(p => p.status === "entregue").reduce((s, p) => s + totalPedido(p, taxaEntregaOk), 0);
  const totalSalaoHoje = faturadoSalao + mesasSalao.reduce((s, m) => s + totMesaVenda(m), 0);
  const totalHoje = totalDeliveryHoje + totalSalaoHoje;
  const novos = counts["novo"] || 0;
  const basePedidos = verFechados ? pedidos : pedidosAtivos;
  const pf = (filtro === "todos" ? basePedidos : basePedidos.filter(p => p.status === filtro)).sort((a, b) => new Date(b.horario) - new Date(a.horario));
  const mediaAv = avaliacoes.length > 0 ? (avaliacoes.reduce((s, a) => s + a.nota, 0) / avaliacoes.length).toFixed(1) : null;
  const cc = { conectando: { cor: "#f59e0b", txt: "conectando..." }, online: { cor: "#10b981", txt: "atualizado às " + (ultimaAtt ? horaFmt(ultimaAtt) : "") }, offline: { cor: "#f59e0b", txt: "modo demonstração" } }[conexao];

  // Fidelidade e Avaliação só entram no menu quando estão ligadas em Config
  // (a de avaliação também quando já existe nota para mostrar). Desligadas,
  // as duas telas ficavam vazias, sem dizer por quê.
  const abaOculta = (k) =>
    (k === "fidelidade" && config?.fidelidade?.ativo === false) ||
    (k === "avaliacoes" && config?.avaliacao?.ativo === false && avaliacoes.length === 0);
  const abas = [
    ["pedidos",    "📋", "Pedidos"],
    ["salao",      "🍽️", "Salão"],
    ["relatorios", "📊", "Relatórios"],
    ["fechamento", "🔒", "Fechamento"],
    ["estoque",    "📦", "Estoque"],
    ["clientes",   "👥", "Clientes"],
    ["cardapio",   "🍢", "Cardápio"],
    ["cupons",     "🎟️", "Cupons"],
    ["fidelidade", "🏆", "Fidelid."],
    ["avaliacoes", "⭐", "Aval."],
    ["whatsapp",   "📱", "WhatsApp"],
    ["config",     "⚙️", "Config"],
  ].filter(([k]) => !abaOculta(k));

  const mesasPendentes = mesasSalao.filter(m => m.status === "chamando" || m.status === "conta").length;

  return (
    <div style={{ fontFamily: "'DM Sans','Segoe UI',sans-serif", minHeight: "100vh", background: T.cream, display: "flex", flexDirection: "column" }}>

      <AvisoConectarImpressora />

      {/* HEADER DESKTOP — oculta para garçom/caixa */}
      {!abrirSalao && <div className="header-desktop" style={{ background: "rgba(255,255,255,0.94)", backdropFilter: "blur(12px)", WebkitBackdropFilter: "blur(12px)", borderBottom: `1px solid ${T.grayL}`, color: T.dark, padding: "0 32px", position: "sticky", top: 0, zIndex: 20, height: 72 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", maxWidth: 1400, margin: "0 auto", width: "100%", height: "100%" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 28 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ width: 40, height: 40, borderRadius: 12, background: `linear-gradient(135deg,${T.wineD},${T.wine})`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, boxShadow: `0 4px 12px ${T.wine}30` }}>👑</div>
              <div>
                <div style={{ fontSize: 10, color: T.gray, letterSpacing: 1.5, textTransform: "uppercase", fontWeight: 600 }}>Painel do Dono</div>
                <div className="serif-title" style={{ fontWeight: 700, fontSize: 19, color: T.dark, lineHeight: 1.1 }}>Império dos Espetos</div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {Object.entries(STATUS_CONFIG).map(([k, c]) => (
                <div key={k} style={{ background: counts[k] > 0 ? c.bg : T.grayLL, borderRadius: 10, padding: "6px 12px", border: `1px solid ${counts[k] > 0 ? c.color+"30" : T.grayL}`, cursor: "pointer", transition: "all 0.15s" }} onClick={() => { setAba("pedidos"); setFiltro(k); }}>
                  <div style={{ fontSize: 15, fontWeight: 700, lineHeight: 1, textAlign: "center", color: counts[k] > 0 ? c.color : T.gray }}>{counts[k] || 0}</div>
                  <div style={{ fontSize: 10, color: counts[k] > 0 ? c.color : T.gray, marginTop: 2, fontWeight: 500 }}>{c.icon} {c.label}</div>
                </div>
              ))}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 24 }}>
            <div style={{ textAlign: "right" }}>
              <div style={{ fontSize: 10, color: T.gray, textTransform: "uppercase", letterSpacing: 1.2, fontWeight: 600, display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
                Faturamento hoje <BotaoOlho aberto={verFaturamento} onClick={() => setVerFaturamento(v => !v)} />
              </div>
              <div className="serif-title" style={{ fontWeight: 700, fontSize: 24, color: T.wine, lineHeight: 1.1 }}>{verFaturamento ? fmtBR(totalHoje) : VALOR_OCULTO}</div>
              <div style={{ fontSize: 10, color: T.gray, marginTop: 3 }}>{verFaturamento ? `🛵 ${fmtBR(totalDeliveryHoje)} · 🍽️ ${fmtBR(totalSalaoHoje)}` : "🛵 •••• · 🍽️ ••••"}</div>
            </div>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
              <span style={{ background: statusLoja.aberto ? T.greenL : T.redL, color: statusLoja.aberto ? T.green : T.red, borderRadius: 20, padding: "3px 12px", fontWeight: 600, fontSize: 11, border: `1px solid ${statusLoja.aberto ? T.green+"30" : T.red+"30"}` }}>
                {statusLoja.aberto ? "● Aberto" : "● Fechado"}
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: T.gray }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <span style={{ width: 6, height: 6, borderRadius: "50%", background: cc.cor }} />
                  {cc.txt}
                </span>
                <button onClick={fetchAll} title="Atualizar" style={{ background: T.grayLL, border: `1px solid ${T.grayL}`, color: T.gray, cursor: "pointer", fontSize: 13, padding: "4px 8px", borderRadius: 8 }}>↻</button>
                {onSair && <button onClick={onSair} title="Sair" style={{ background: T.wineL, border: `1px solid ${T.wine}30`, color: T.wine, cursor: "pointer", fontSize: 12, padding: "4px 8px", borderRadius: 8, fontWeight: 600 }}>🔒</button>}
              </div>
            </div>
          </div>
        </div>
      </div>}

      {/* HEADER MOBILE — compacto, oculta para garçom/caixa */}
      {!abrirSalao && <div className="header-mobile" style={{ background: "rgba(255,255,255,0.92)", backdropFilter: "blur(12px)", WebkitBackdropFilter: "blur(12px)", borderBottom: `1px solid ${T.grayL}`, padding: "12px 18px", position: "sticky", top: 0, zIndex: 20, display: "none" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ width: 34, height: 34, borderRadius: 10, background: `linear-gradient(135deg,${T.wineD},${T.wine})`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16, boxShadow: `0 2px 8px ${T.wine}30` }}>👑</div>
            <div>
              <div className="serif-title" style={{ fontWeight: 700, fontSize: 15, color: T.dark, lineHeight: 1.1 }}>Império dos Espetos</div>
              <div style={{ fontSize: 10, color: T.gray, marginTop: 2, display: "flex", alignItems: "center", gap: 4 }}>
                <span style={{ width: 6, height: 6, borderRadius: "50%", background: cc.cor, display: "inline-block" }} />
                {statusLoja.aberto ? "Aberto agora" : "Fechado"}
              </div>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ textAlign: "right" }}>
              {/* Mesmo olhinho do cabecalho do computador: no celular o valor ficava sempre a mostra */}
              <div style={{ fontSize: 9, color: T.gray, textTransform: "uppercase", letterSpacing: 1.2, fontWeight: 600, display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 4 }}>
                Hoje <BotaoOlho aberto={verFaturamento} onClick={() => setVerFaturamento(v => !v)} />
              </div>
              <div className="serif-title" style={{ fontWeight: 700, fontSize: 18, color: T.wine, lineHeight: 1 }}>{verFaturamento ? fmtBR(totalHoje) : VALOR_OCULTO}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button onClick={fetchAll} title="Atualizar" style={{ background: T.grayLL, border: `1px solid ${T.grayL}`, color: T.gray, cursor: "pointer", fontSize: 14, padding: "6px 10px", borderRadius: 10 }}>↻</button>
              {onSair && <button onClick={onSair} title="Sair" style={{ background: T.wineL, border: `1px solid ${T.wine}30`, color: T.wine, cursor: "pointer", fontSize: 13, padding: "6px 10px", borderRadius: 10, fontWeight: 600 }}>🔒</button>}
            </div>
          </div>
        </div>
      </div>}

      {/* BODY — sidebar + content */}
      <div style={{ display: "flex", flex: 1, maxWidth: 1400, margin: "0 auto", width: "100%" }}>

        {/* SIDEBAR DESKTOP — oculta para garçom/caixa */}
        {!abrirSalao && <div className="sidebar-desktop" style={{ width: 180, background: "#fff", borderRight: "1px solid #e8e8e8", display: "flex", flexDirection: "column", position: "sticky", top: 57, height: "calc(100vh - 57px)", overflowY: "auto", flexShrink: 0 }}>
          <div style={{ padding: "12px 8px", display: "flex", flexDirection: "column", gap: 2 }}>
            {abas.map(([k, icon, label]) => (
              <button key={k} onClick={() => setAba(k)} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 10, border: "none", cursor: "pointer", background: aba === k ? "#fef0ed" : "transparent", color: aba === k ? "#7b1a0a" : "#666", fontWeight: aba === k ? 700 : 500, fontSize: 13, transition: "all 0.15s", textAlign: "left", position: "relative" }}>
                <span style={{ fontSize: 18, flexShrink: 0 }}>{icon}</span>
                <span>{label}</span>
                {k === "pedidos" && novos > 0 && <span style={{ position: "absolute", right: 10, background: "#f59e0b", color: "#fff", borderRadius: 10, padding: "1px 6px", fontSize: 10, fontWeight: 800 }}>{novos}</span>}
                {k === "salao" && mesasPendentes > 0 && <span style={{ position: "absolute", right: 10, background: "#8b5cf6", color: "#fff", borderRadius: 10, padding: "1px 6px", fontSize: 10, fontWeight: 800 }}>{mesasPendentes}</span>}
                {aba === k && <div style={{ position: "absolute", left: 0, top: "20%", bottom: "20%", width: 3, background: "#7b1a0a", borderRadius: "0 3px 3px 0" }} />}
              </button>
            ))}
          </div>
          <div style={{ marginTop: "auto", padding: "12px 14px", borderTop: "1px solid #f0f0f0", fontSize: 11, color: "#bbb" }}>
            {mediaAv && <div style={{ marginBottom: 4 }}>⭐ {mediaAv}</div>}
            <div style={{ marginBottom: 8 }}>v5.0 — Baileys</div>
            {onSair && (
              <button onClick={onSair} style={{ width: "100%", background: "#fee2e2", color: "#ef4444", border: "1px solid #fca5a5", borderRadius: 8, padding: "7px 0", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>
                🔒 Sair
              </button>
            )}
          </div>
        </div>}

        {/* CONTEÚDO PRINCIPAL */}
        {/* Duas pessoas mexeram na mesma mesa: o servidor manda, e quem estava
            editando precisa saber que a tela mudou embaixo dele. */}
        {conflitoMesa && (
          <div style={{
            position: "fixed", top: 14, left: "50%", transform: "translateX(-50%)",
            background: "#fef3c7", border: "1.5px solid #f59e0b", color: "#92400e",
            borderRadius: 12, padding: "10px 16px", fontSize: 13, fontWeight: 600,
            zIndex: 9999, boxShadow: "0 4px 20px rgba(0,0,0,0.15)", maxWidth: "92vw", textAlign: "center",
          }}>
            {conflitoMesa.juntou
              ? <>🔄 {mesasSalao.find(m => m.id === conflitoMesa.mesa)?.nome || `Mesa ${conflitoMesa.mesa}`} também foi mexida em outro aparelho — juntei com o que foi lançado aqui</>
              : <>⚠️ {mesasSalao.find(m => m.id === conflitoMesa.mesa)?.nome || `Mesa ${conflitoMesa.mesa}`} foi alterada em outro aparelho — a tela foi atualizada</>}
          </div>
        )}

        {saudeSync && (
          <div role="alert" style={{
            position: "fixed", bottom: 14, left: "50%", transform: "translateX(-50%)",
            background: "#fee2e2", border: "2px solid #dc2626", color: "#7f1d1d",
            borderRadius: 12, padding: "10px 16px", fontSize: 13, fontWeight: 700, lineHeight: 1.4,
            zIndex: 9998, boxShadow: "0 4px 20px rgba(0,0,0,0.2)", maxWidth: "92vw", textAlign: "center",
          }}>
            {saudeSync.tipo === "envio"
              ? <>⚠️ Este aparelho não está conseguindo enviar as mesas ao servidor desde {new Date(saudeSync.desde).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}. O que for lançado aqui ainda não aparece nos outros aparelhos.<br /><span style={{ fontWeight: 600 }}>Confira a internet. Não recarregue a página: o que não foi enviado se perderia.</span></>
              : <>⚠️ Sem receber as mesas do servidor desde {new Date(saudeSync.desde).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}. O que os outros aparelhos lançam pode não estar aparecendo aqui. Confira a internet.</>}
          </div>
        )}

        <div className="main-content" style={{ flex: 1, minWidth: 0, overflow: "auto", background: T.cream }}>

          {/* Alerta novos pedidos */}
          {novos > 0 && aba === "pedidos" && (
            <div style={{ background: T.amberL, borderBottom: `2px solid ${T.amber}`, padding: "10px 20px", display: "flex", alignItems: "center", gap: 8, fontSize: 14, color: T.amber, fontWeight: 600, borderRadius: 0 }}>
              🔔 <strong>{novos} novo{novos > 1 ? "s" : ""} pedido{novos > 1 ? "s" : ""}</strong> aguardando!
            </div>
          )}

          {/* Filtros de status */}
          {aba === "pedidos" && (
            <div style={{ background: T.white, padding: "12px 16px", display: "flex", gap: 6, flexWrap: "wrap", borderBottom: `1px solid ${T.grayL}` }}>
              {[["todos","📋 Todos"], ...Object.entries(STATUS_CONFIG).map(([k, v]) => [k, v.icon + " " + v.label])].map(([k, l]) => (
                <button key={k} onClick={() => setFiltro(k)} style={{ whiteSpace: "nowrap", padding: "6px 14px", borderRadius: 20, border: `1px solid ${filtro===k ? T.wine : T.grayL}`, cursor: "pointer", fontSize: 13, fontWeight: filtro === k ? 600 : 400, background: filtro === k ? T.wine : T.white, color: filtro === k ? T.white : T.gray, transition: "all 0.15s", fontFamily: "'DM Sans',sans-serif" }}>
                  {l}{k !== "todos" && counts[k] > 0 && <span style={{ marginLeft: 5, background: filtro===k ? "rgba(255,255,255,0.25)" : T.wineL, color: filtro===k ? T.white : T.wine, borderRadius: 10, padding: "1px 6px", fontSize: 11, fontWeight: 700 }}>{counts[k]}</span>}
                </button>
              ))}
            </div>
          )}

          {/* Conteúdo das abas */}
          {aba === "pedidos" && (
            <div className="pedidos-grid" style={{ padding: "20px", display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(340px, 1fr))", gap: 14 }}>
              {pf.length === 0
                ? <div style={{ gridColumn: "1/-1", textAlign: "center", padding: "100px 20px", color: T.gray }}>
                    <div style={{ fontSize: 64, marginBottom: 16, opacity: 0.25 }}>🍢</div>
                    <div className="serif-title" style={{ fontSize: 22, color: T.dark, fontWeight: 700, marginBottom: 6 }}>Nenhum pedido por aqui</div>
                    <div style={{ fontSize: 14, color: T.gray }}>{filtro === "todos" ? "Os pedidos aparecerão aqui assim que chegarem pelo WhatsApp" : `Nenhum pedido com status "${STATUS_CONFIG[filtro]?.label || filtro}"`}</div>
                  </div>
                : pf.map(p => <PedidoCard key={p.id} pedido={p} expanded={expanded === p.id} onToggle={() => setExpanded(expanded === p.id ? null : p.id)} onStatus={updateStatus} onPagamento={updatePagamento} onEdit={editPedido} cardapio={cardapio} taxaEntrega={taxaEntregaOk} atualizando={!!atualizando[p.id]} />)
              }
              {qtdFechados > 0 && (
                <div style={{ gridColumn: "1/-1", textAlign: "center", fontSize: 12, color: T.gray, padding: "4px 0 12px" }}>
                  🔒 {qtdFechados} pedido{qtdFechados !== 1 ? "s" : ""} de caixa já fechado{qtdFechados !== 1 ? "s" : ""}
                  {" "}<button onClick={() => setVerFechados(v => !v)} style={{ background: "transparent", border: "none", color: T.wine, fontWeight: 700, cursor: "pointer", fontSize: 12, padding: 0, textDecoration: "underline", fontFamily: "'DM Sans',sans-serif" }}>{verFechados ? "ocultar" : "mostrar"}</button>
                  {" "}· o histórico completo fica em Relatórios e Fechamento
                </div>
              )}
            </div>
          )}

          {aba === "relatorios"  && <Relatorios pedidos={pedidos} taxaEntrega={taxaEntregaOk} faturadoSalao={faturadoSalao} mesasSalao={mesasSalao} setMesasSalaoRel={setMesasSalao} historicoSalao={historicoSalao} setHistoricoSalao={setHistoricoSalao} setFaturadoSalaoRel={setFaturadoSalao} />}
          {aba === "fechamento"  && <FechamentoDia backendUrl={BACKEND_URL} pedidos={pedidos} historicoSalao={historicoSalao} faturadoSalao={faturadoSalao} mesasSalao={mesasSalao} onFechou={aoFecharCaixa} periodo={periodoCaixa} />}
          {aba === "estoque"     && <Estoque backendUrl={BACKEND_URL} cardapio={cardapio} />}
          {aba === "clientes"    && <Clientes pedidos={pedidos} taxaEntrega={taxaEntregaOk} />}
          {aba === "cardapio"    && <Cardapio cardapio={cardapio} onReload={fetchAll} />}
          {aba === "cupons"      && <Cupons cupons={cupons} onReload={fetchAll} />}
          {aba === "fidelidade"  && <Fidelidade pedidos={pedidos} config={config} />}
          {aba === "avaliacoes"  && <Avaliacoes avaliacoes={avaliacoes} />}
          {aba === "salao"       && <SalaoIntegrado cardapio={cardapio} perfilSalao={abrirSalao ? perfilSalao : (perfilSalao || "caixa")} setPerfilSalao={setPerfilSalao} mesasSalao={mesasSalao} setMesasSalao={setMesasSalao} faturadoSalao={faturadoSalao} setFaturadoSalao={setFaturadoSalao} selSalao={selSalao} setSelSalao={setSelSalao} telaSalaoGlobal={telaSalao} setTelaSalaoGlobal={setTelaSalaoGlobal} isDono={!abrirSalao} historicoSalao={historicoSalao} setHistoricoSalao={setHistoricoSalao} onSairApp={onSair} garcomLogado={garcomLogado} onMesaEditada={marcarMesaEditada} onMesaRemovida={removerMesaExtra} onMesaAtualizada={aplicarMesaAutoritativa} onTransferirMesa={transferirMesa} />}
          {aba === "whatsapp"   && <WhatsAppConexao conexao={conexao} backendUrl={BACKEND_URL} />}
          {aba === "config"      && <Configuracoes config={config} onSave={saveConfig} statusLoja={statusLoja} garcons={garcons} onReloadGarcons={fetchAll} />}
        </div>
      </div>

      {/* BARRA INFERIOR MOBILE — oculta para garçom/caixa */}
      {!abrirSalao && <div className="mobile-nav" style={{ display: "none" }}>

        {/* Drawer "Mais" — abre por cima da barra */}
        {maisAberto && (
          <>
            <div onClick={()=>setMaisAberto(false)} style={{ position:"fixed", inset:0, zIndex:48, background:"rgba(0,0,0,0.3)" }}/>
            <div style={{ position:"fixed", bottom:56, left:0, right:0, zIndex:49, background:T.white, borderRadius:"20px 20px 0 0", boxShadow:"0 -4px 24px rgba(0,0,0,0.15)", padding:"8px 8px 4px" }}>
              <div style={{ width:36, height:4, background:T.grayL, borderRadius:2, margin:"0 auto 12px" }}/>
              <div style={{ display:"grid", gridTemplateColumns:"repeat(4,1fr)", gap:4, padding:"0 4px 8px" }}>
                {[
                  ["fechamento", "🔒", "Fechamento"],
                  ["clientes",   "👥", "Clientes"],
                  ["cardapio",   "🍢", "Cardápio"],
                  ["cupons",     "🎟️", "Cupons"],
                  ["fidelidade", "🏆", "Fidelid."],
                  ["avaliacoes", "⭐", "Aval."],
                  ["whatsapp",   "📱", "WhatsApp"],
                  ["config",     "⚙️", "Config"],
                ].filter(([k]) => !abaOculta(k)).map(([k, icon, label]) => (
                  <button key={k} onClick={()=>{ setAba(k); setMaisAberto(false); }} style={{
                    padding:"10px 4px 8px", border:"none", cursor:"pointer",
                    borderRadius:12, display:"flex", flexDirection:"column", alignItems:"center", gap:4,
                    background: aba===k ? T.wineL : T.grayLL,
                    color: aba===k ? T.wine : T.gray,
                  }}>
                    <span style={{ fontSize:22 }}>{icon}</span>
                    <span style={{ fontSize:10, fontWeight: aba===k ? 700 : 400 }}>{label}</span>
                  </button>
                ))}
              </div>
            </div>
          </>
        )}

        {/* Barra fixa com 5 abas principais + Mais */}
        <div style={{ position:"fixed", bottom:0, left:0, right:0, background:T.white, borderTop:`1px solid ${T.grayL}`, display:"flex", zIndex:50, boxShadow:"0 -4px 20px rgba(28,25,23,0.08)", paddingBottom:"env(safe-area-inset-bottom)" }}>
          {[
            ["pedidos",    "📋", "Pedidos"],
            ["salao",      "🍽️", "Salão"],
            ["relatorios", "📊", "Relatórios"],
          ].map(([k, icon, label]) => (
            <button key={k} onClick={() => { setAba(k); setMaisAberto(false); }} style={{ flex:1, padding:"8px 2px 10px", border:"none", background:"none", cursor:"pointer", display:"flex", flexDirection:"column", alignItems:"center", gap:2, color: aba===k ? T.wine : T.gray, position:"relative", transition:"color 0.15s" }}>
              <span style={{ fontSize: aba===k ? 21 : 19 }}>{icon}</span>
              <span style={{ fontSize:9, fontWeight: aba===k ? 700 : 400, whiteSpace:"nowrap" }}>{label}</span>
              {aba===k && <div style={{ position:"absolute", top:0, left:"20%", right:"20%", height:2, background:T.wine, borderRadius:"0 0 4px 4px" }}/>}
              {k==="pedidos" && novos>0 && <span style={{ position:"absolute", top:5, right:"18%", background:T.amber, color:T.white, borderRadius:10, padding:"0 4px", fontSize:9, fontWeight:800, minWidth:14, textAlign:"center" }}>{novos}</span>}
              {k==="salao" && mesasPendentes>0 && <span style={{ position:"absolute", top:5, right:"18%", background:T.purple, color:T.white, borderRadius:10, padding:"0 4px", fontSize:9, fontWeight:800, minWidth:14, textAlign:"center" }}>{mesasPendentes}</span>}
            </button>
          ))}

          {/* Aba Estoque como 4ª fixa */}
          <button onClick={()=>{ setAba("estoque"); setMaisAberto(false); }} style={{ flex:1, padding:"8px 2px 10px", border:"none", background:"none", cursor:"pointer", display:"flex", flexDirection:"column", alignItems:"center", gap:2, color: aba==="estoque" ? T.wine : T.gray, position:"relative" }}>
            <span style={{ fontSize: aba==="estoque" ? 21 : 19 }}>📦</span>
            <span style={{ fontSize:9, fontWeight: aba==="estoque" ? 700 : 400 }}>Estoque</span>
            {aba==="estoque" && <div style={{ position:"absolute", top:0, left:"20%", right:"20%", height:2, background:T.wine, borderRadius:"0 0 4px 4px" }}/>}
          </button>

          {/* Botão Mais */}
          <button onClick={()=>setMaisAberto(p=>!p)} style={{ flex:1, padding:"8px 2px 10px", border:"none", background:"none", cursor:"pointer", display:"flex", flexDirection:"column", alignItems:"center", gap:2, color: maisAberto ? T.wine : T.gray, position:"relative" }}>
            <span style={{ fontSize:19 }}>⋯</span>
            <span style={{ fontSize:9, fontWeight: maisAberto ? 700 : 400 }}>Mais</span>
            {/* Badge se aba atual está no menu "mais" */}
            {["clientes","cardapio","cupons","fidelidade","avaliacoes","whatsapp","config"].includes(aba) && (
              <div style={{ position:"absolute", top:0, left:"20%", right:"20%", height:2, background:T.wine, borderRadius:"0 0 4px 4px" }}/>
            )}
          </button>
        </div>
      </div>}

      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Playfair+Display:wght@600;700&family=DM+Sans:wght@300;400;500;600;700&display=swap');

        /* ── TIPOGRAFIA GLOBAL ── */
        body, button, input, select, textarea {
          font-family: 'DM Sans', 'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif;
          -webkit-font-smoothing: antialiased;
          -moz-osx-font-smoothing: grayscale;
          letter-spacing: -0.01em;
        }
        .serif-title {
          font-family: 'Playfair Display', Georgia, serif !important;
          letter-spacing: -0.02em;
          font-weight: 700;
        }

        /* ── ANIMAÇÕES GLOBAIS ── */
        @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.75; } }
        @keyframes slideDown { from { opacity: 0; transform: translateX(-50%) translateY(-20px); } to { opacity: 1; transform: translateX(-50%) translateY(0); } }
        @keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes shimmer { 0% { background-position: -200% 0; } 100% { background-position: 200% 0; } }

        .fade-in { animation: fadeIn 0.3s ease-out; }

        /* ── MICROINTERAÇÕES ── */
        button {
          transition: all 0.15s ease;
          -webkit-tap-highlight-color: transparent;
        }
        button:active:not(:disabled) {
          transform: scale(0.97);
          transition: transform 0.05s ease;
        }

        /* Cards com hover sutil em desktop */
        @media (hover: hover) {
          .card-hover:hover {
            transform: translateY(-2px);
            box-shadow: 0 8px 24px rgba(28,25,23,0.10);
          }
        }

        /* ── SCROLLBAR DELICADA ── */
        ::-webkit-scrollbar { width: 6px; height: 6px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: rgba(139,38,53,0.12); border-radius: 10px; }
        ::-webkit-scrollbar-thumb:hover { background: rgba(139,38,53,0.25); }

        /* ── INPUTS REFINADOS ── */
        input, select, textarea {
          min-height: 40px;
          transition: border-color 0.15s, box-shadow 0.15s;
        }
        input:focus, select:focus, textarea:focus {
          outline: none;
          border-color: #8B2635 !important;
          box-shadow: 0 0 0 3px rgba(139,38,53,0.08);
        }
        textarea { min-height: 60px; }

        * { box-sizing: border-box; }

        /* ── MOBILE ── */
        @media (max-width: 768px) {
          .header-desktop { display: none !important; }
          .header-mobile { display: block !important; }
          .sidebar-desktop { display: none !important; }
          .mobile-nav { display: block !important; }
          .main-content { padding-bottom: 72px !important; }
          input, select, textarea { font-size: 16px !important; }
          .pedidos-grid { padding: 12px !important; grid-template-columns: 1fr !important; gap: 10px !important; }
          button { min-height: 38px; }
          body, #root { overflow-x: hidden; max-width: 100vw; }
        }
        @media (min-width: 769px) {
          .header-mobile { display: none !important; }
          .mobile-nav { display: none !important; }
        }

        /* ── MOBILE NAV: glassmorphism iOS-like ── */
        .mobile-nav > div:last-child {
          backdrop-filter: blur(20px);
          -webkit-backdrop-filter: blur(20px);
          background: rgba(255,255,255,0.85) !important;
        }
      `}</style>
    </div>
  );
}
