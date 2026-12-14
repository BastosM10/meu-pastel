# Meu Pastel

Aplicativo web instalável para controle diário da pastelaria, feito para celular e computador.

## Instalar no iPhone

1. Abra o link do app no Safari.
2. Toque em **Compartilhar** e depois em **Adicionar à Tela de Início**.
3. Abra o ícone Meu Pastel.

## Sincronização entre aparelhos

No app, abra **Relatórios → Sincronização segura** e crie uma conta com e-mail e senha. Entre com a mesma conta em cada aparelho. O app sincroniza os dados ao registrar mudanças e também a cada minuto enquanto estiver aberto.

O banco Supabase guarda os dados em uma linha por conta. Row Level Security (RLS) e políticas `auth.uid() = user_id` restringem cada conta aos próprios dados. O arquivo `supabase-schema.sql` documenta a tabela e essas políticas.

## Backup

Use **Baixar backup** de vez em quando para guardar uma cópia JSON. A sincronização pela nuvem ajuda a manter os aparelhos atualizados; o backup permite recuperar os dados se necessário.

## Relatórios

Na aba **Diário**, escolha uma data e toque em **Gerar relatório do dia** para ver as vendas, valores recebidos e valores anotados por cliente. Na aba **Clientes**, pesquise pelo nome e abra o histórico para ver a data e a quantidade de cada venda. Em **Relatórios**, gere os documentos Word de devedores e da padaria quando precisar.

