# CodXis PDV — Frente de Caixa em Abas

Extensão para **Google Chrome** e **Microsoft Edge** (Manifest V3) que:

1. divide a Frente de Caixa (`Realizar Venda`) do CodXis em duas abas, **PRODUTOS** e **PAGAMENTO**,
   usando os próprios painéis do sistema (nada é recriado);
2. **recupera os produtos da venda** depois de F5 / Ctrl+R, reinserindo-os pelo fluxo nativo do
   CodXis. Depois de uma venda finalizada nada é recuperado.

## Instalar

1. Abra `chrome://extensions` (Edge: `edge://extensions`).
2. Ligue o **Modo do desenvolvedor**.
3. **Carregar sem compactação** → escolha a pasta **`frente-caixa-abas`** (a que contém o `manifest.json`).
4. Abra (ou recarregue) **Realizar Venda** no CodXis.

Para atualizar depois de trocar os arquivos: botão **↻** no cartão da extensão e recarregar o PDV.

Requer Chrome/Edge 111 ou mais novo.

## Como funciona

### Análise da Frente de Caixa original

| Item | O que o CodXis faz |
|---|---|
| Tecnologia | JSF (Jakarta Faces) + PrimeFaces 13 + jQuery, um único formulário `formNFCe` |
| Layout | `#formNFCe > .split` com dois `.panel` lado a lado: produtos e pagamento |
| Inclusão de produto | campo `…:codigoProduto_input` + `…:quantidade`; o Enter (no `onkeyup`) chama `validarEnter` → `selecionaProduto()` (remoteCommand) |
| Grade | `dialogGrade` com a tabela `datatableItensGrade` (paginada) |
| Ajustes do item | menu **Ação** da linha: Excluir, Alterar Preço, Aplicar Desconto, Aplicar Acréscimo, Alterar Quantidade… |
| Carrinho | **no servidor**, num bean com escopo de *view*; a tabela é só o reflexo |
| Finalização | o servidor esvazia o carrinho e abre `dialogDanfe` ("Venda Finalizada com Sucesso!"); o botão Voltar **recarrega a página** |
| Por que some no F5 | cada carregamento cria uma *view* nova, e o servidor entrega o carrinho vazio |

### Abas
A barra é inserida acima de `.split`. Cada aba só esconde o outro painel (CSS). O pagamento é a tela
original, com todos os campos, validações e atalhos. Os atalhos de pagamento que aparecem na tela
(F1, F2, Ctrl+3, Ctrl+4, ALT+1…) abrem a aba Pagamento antes de o CodXis tratar a tecla, e nenhuma tecla
é bloqueada. Fonte e cores são copiadas dos botões nativos em tempo de execução.

### Persistência
- **Espelho:** após cada resposta AJAX que redesenha a tabela de produtos, a extensão lê a tabela
  desenhada **pelo servidor** e grava em `chrome.storage.local`: código, descrição, variante da
  grade, quantidade, preço, desconto e acréscimo.
- **Restauração (só no F5 / Ctrl+R):** ao recarregar o PDV com o carrinho do servidor vazio e uma venda
  salva, cada item é reinserido **pelo fluxo nativo** (código + quantidade + Enter → variante da grade →
  desconto / acréscimo pelo menu do item). Preço, impostos e totais são recalculados pelo próprio CodXis.
- **Entrada sem F5** (menu, nova aba, navegador reaberto): a venda **não** é restaurada sozinha. Se havia
  uma venda não finalizada, a barra mostra "Recuperar itens" ou "Descartar".
- **Venda finalizada:** assim que o comprovante "Venda Finalizada" aparece, a venda salva é apagada, mesmo
  que a tabela ainda mostre os itens. Uma marca na aba (sessionStorage) garante que o "Voltar" do
  comprovante, que recarrega a página, nunca restaure essa venda. A marca some quando a próxima venda
  recebe o primeiro item.
- **Nunca grava** durante o carregamento ou a restauração, então o carregamento não apaga a venda salva.
- **Limpeza:** quando a finalização é confirmada (comprovante) ou quando o
  carrinho fica vazio logo depois de uma ação **real** do operador: Cancelar Venda (F9), Cancelar Item
  (F7) ou Excluir. Os cliques da própria extensão não contam. Se o carrinho esvaziar por qualquer outro
  motivo, a venda salva é **preservada** e a barra oferece "Recuperar itens" ou "Descartar".
- **Sem duplicar:** a restauração só roda quando o carrinho do servidor está vazio. Se houver itens na
  tela diferentes dos salvos, o operador escolhe entre acrescentar os salvos ou manter só a tela.
- **Preço alterado no cadastro:** o preço não é forçado (regra financeira do sistema). A extensão só avisa.
- **Falhas:** item que não pôde ser recuperado (inativo, sem dados fiscais, variante inexistente…) fica
  listado em "Ver itens" na barra, com **Tentar novamente** e **Descartar pendentes**, e continua salvo.
  Se o sistema pedir senha/autorização, a recuperação pausa e o operador continua pelo botão.

### Modo padrão — **Shift+F8**
A Frente de Caixa **sempre abre nas abas**. **Shift+F8** alterna para o layout original do CodXis
(produtos e pagamento lado a lado, botões e ícone do operador de volta ao lugar de origem), e apertar
de novo volta às abas. A escolha não é guardada: ao recarregar, volta às abas. A recuperação dos
produtos continua ativa nos dois modos. O atalho é capturado antes do CodXis, então não abre o "Consultar Vendas"
(F8). O F8 sozinho continua funcionando normalmente.

### Ajustes de layout (só com as abas ativas)
- **Produtos:** Consultar Vendas (F8), Cancelar Venda (F9), Cancelar Item (F7) e Trocar Tipo de Envio
  ficam no rodapé da aba. São os botões originais, movidos, com os mesmos atalhos e validações.
- **Pagamento:** sem barra de rolagem. Pago/Restante/Troco ficam numa linha e os botões do rodapé numa
  linha só, aproveitando a largura total.
- **Ícone de acesso do operador** (bolinha com as iniciais): fica na barra das abas, visível nas duas,
  com o menu nativo que abre ao passar o mouse.

### Isolamento entre empresas, operadores e abas
- A chave da venda salva é `SHA-256(domínio + empresa ativa + operador)`. Empresa e operador são lidos
  da sessão logada (seletor de empresas e nome/tipo do usuário no topo do sistema). Nada é fixo no código,
  e só o hash é guardado.
- Cada aba aberta da Frente de Caixa reserva um *slot* exclusivo (Web Locks). Duas abas nunca
  compartilham nem duplicam a mesma venda, e cada uma recupera a sua após F5.
- Se a empresa/operador não puder ser identificado, a persistência fica **desligada** nessa página
  (as abas continuam funcionando) e a barra mostra "Recuperação de venda indisponível".

## Arquivos

```
frente-caixa-abas/
├── manifest.json
├── README.md
└── src/
    ├── page-bridge.js   # mundo da página: acompanha o AJAX do JSF e aciona os componentes PrimeFaces
    ├── storage.js       # chrome.storage.local com fila, novas tentativas e validação
    ├── cart-manager.js  # identificação da sessão, espelho, restauração e limpeza
    ├── navigation.js    # abas, atalhos, status, avisos e tela de recuperação
    ├── content.js       # inicialização única
    └── content.css      # estilos (prefixo cxpdv-)
```

Não há `background.js`: nada precisa rodar fora da página.

## Limitações conhecidas

- O que fica salvo são os **produtos**. Os dados do lado do pagamento (cliente, CPF/CNPJ, vendedor,
  formas de pagamento lançadas) não são restaurados: eles são preenchidos na etapa final e restaurá-los
  automaticamente poderia lançar pagamentos em duplicidade.
- "Alterar Preço" feito manualmente num item não é reaplicado. Se o preço restaurado for diferente do
  salvo, a extensão avisa.
- Se o sistema exigir senha de supervisor para desconto, a recuperação pausa até o operador confirmar.
- Depende dos ids estáveis do JSF (`tableProdutosNovoLayout`, `codigoProduto_input`, `dialogDanfe`…).
  Se o CodXis mudar essa tela, as abas e a recuperação se desligam sozinhas, sem afetar a venda.
