# 検索式パーサー

mygramdb-clientライブラリには、Web形式の検索構文をMygramDBクエリに変換する強力な検索式パーサーが含まれています。

## 概要

このパーサーを使用すると、ユーザーはGoogle検索のような馴染みのある構文を使用して直感的な検索クエリを記述できます。必須用語、除外用語、OR演算子、グループ化がサポートされています。

## ネイティブ実装

パーサーにはJavaScriptとC++の両方の実装があります。`client-factory`からインポートすると、ライブラリは自動的にネイティブC++実装を使用し、利用できない場合はJavaScriptにフォールバックします。

```typescript
import { simplifySearchExpression } from 'mygramdb-client';

// ネイティブC++が利用可能なら使用、なければJavaScript
const expr = simplifySearchExpression('hello world');

// JavaScript実装を強制
import { simplifySearchExpressionJS } from 'mygramdb-client';
const exprJS = simplifySearchExpressionJS('hello world');
```

## 構文

### 基本構文

| 構文 | 説明 | 例 |
|--------|-------------|---------|
| `+term` | 必須用語(必ず出現する) | `+golang` |
| `-term` | 除外用語(出現してはいけない) | `-deprecated` |
| `term1 term2` | 複数の用語(暗黙のAND) | `golang tutorial` |
| `"phrase"` | 引用句(完全一致) | `"hello world"` |
| `(expr)` | グループ化 | `(python OR ruby)` |
| `term1 OR term2` | 論理OR | `golang OR rust` |

### 解釈の規則

- `OR` は単独の語であるときだけ演算子として扱われ、大文字・小文字は問いません。`OR-tools` のように `OR` で始まるだけの語は通常の用語です。
- 引用句は、中身がグループのように見えても常にフレーズです。`"(a OR b)"` はそのままの文字列として検索され、ブールのグループにはなりません。
- `-` の後ろのグループはグループ全体を除外します。入れ子でも同じで、`x +(a -(b OR c))` は `x AND (a NOT (b OR c))` になります。
- 用語を区切るのは ASCII の空白と全角スペース（U+3000）だけです。その他の Unicode 空白は用語の一部として残り、送信時にクォートされます。

### 構文の組み合わせ

異なる構文要素を組み合わせて、複雑なクエリを作成できます:

```typescript
+golang +(tutorial OR guide) -deprecated "best practices"
```

この検索は以下の条件を満たすドキュメントを検索します:
- 「golang」を必ず含む
- 「tutorial」または「guide」のいずれかを必ず含む
- 「deprecated」を含まない
- 「best practices」というフレーズを含むべき

```typescript
convertSearchExpression('golang "machine learning" -php +(tutorial OR guide)');
// 戻り値: 'golang AND "machine learning" AND (tutorial OR guide) AND NOT php'
```

![Web 形式の入力 golang "machine learning" -php +(tutorial OR guide) を 4 つの項に分け、サーバーへ送るクエリ golang AND "machine learning" AND (tutorial OR guide) AND NOT php に組み立てる過程を示した図です。](../images/search-expression-ja.svg)

## 関数

### parseSearchExpressionNative()

```typescript
function parseSearchExpressionNative(expression: string): {
  mainTerm: string;
  andTerms: string[];
  notTerms: string[];
}
```

**高性能なネイティブ C++ パーサー** - Web形式の検索式を構造化された用語に変換します。この関数は、利用可能な場合はネイティブ C++ 実装を自動的に使用し、ネイティブバインディングがビルドされていない場合は JavaScript パーサーにフォールバックします。

**パラメータ:**
- `expression` (string) - Web形式の検索式

**戻り値:** 解析された用語を含むオブジェクト

**例外:** 式が無効な場合、または正の用語がない場合は Error をスロー

**パフォーマンス:** ネイティブ実装は、特に高スループットアプリケーションにおいて、複雑な式の解析で大幅に優れたパフォーマンスを提供します。

**例:**
```typescript
import { parseSearchExpressionNative } from 'mygramdb-client';

const result = parseSearchExpressionNative('+golang tutorial -old');
console.log(result);
// {
//   mainTerm: 'golang',
//   andTerms: ['tutorial'],
//   notTerms: ['old']
// }

// クライアントでの使用
const results = await client.search('articles', result.mainTerm, {
  andTerms: result.andTerms,
  notTerms: result.notTerms,
});
```

**注意:** クォートされたフレーズの用語はプレーンテキストです（`"machine learning"` ではなく `machine learning`）。クォート処理は下流で一度だけ適用されます — `mainTerm`/`andTerms`/`notTerms` を `client.search()` に渡した際にクライアント自身がエスケープするため、二重にエスケープされることなくフレーズがそのままサーバーに届きます。

### parseSearchExpression()

```typescript
function parseSearchExpression(expression: string): SearchExpression
```

Web形式の検索式を構造化された形式に解析します。

**パラメータ:**
- `expression` (string) - Web形式の検索式

**戻り値:** SearchExpressionオブジェクト

**例外:** 式が無効な場合はErrorをスロー

**例:**
```typescript
import { parseSearchExpression } from 'mygramdb-client';

const parsed = parseSearchExpression('+golang -old (tutorial OR guide)');
console.log(parsed);
// {
//   requiredTerms: ['golang'],
//   excludedTerms: ['old'],
//   requiredIsGroup: [false],
//   excludedIsGroup: [false],
//   rawExpression: '(tutorial OR guide)'
// }
```

プレフィックスのない用語はすべて `+` を付けた場合と同じく必須です。`golang rust`
は両方の語を含むことを意味します。`rawExpression` には入力のうち OR ／ 括弧の
部分が入り、括弧の外に OR がある入力は全体がここに入るため、用語と組み合わせても
重複や欠落が起きません。`+` ／ `-` の後ろのグループは `requiredIsGroup` ／
`excludedIsGroup` に印が付き、グループのように見えるだけの引用句と区別されます。

### convertSearchExpression()

```typescript
function convertSearchExpression(expression: string): string
```

Web形式の検索式をMygramDBクエリ形式に変換します。

**パラメータ:**
- `expression` (string) - Web形式の検索式

**戻り値:** MygramDBクエリ文字列

**例:**
```typescript
import { convertSearchExpression } from 'mygramdb-client';

convertSearchExpression('golang tutorial');
// 戻り値: 'golang AND tutorial'

convertSearchExpression('+golang +tutorial');
// 戻り値: 'golang AND tutorial'

convertSearchExpression('+golang -old');
// 戻り値: 'golang AND NOT old'

convertSearchExpression('python OR ruby');
// 戻り値: '(python OR ruby)'

convertSearchExpression('+golang +(tutorial OR guide)');
// 戻り値: 'golang AND (tutorial OR guide)'

convertSearchExpression('golang python OR ruby');
// 戻り値: '(golang python OR ruby)'
```

戻り値は常に MygramDB のブール式であり、Web 形式がそのまま素通りすることは
ありません。`+` と `-` は `AND` と `AND NOT` に解決され、括弧の外に OR を含む式は
全体が 1 つのグループになります。暗黙の AND は OR より強く結合するため、
`a OR b c` は `a OR (b c)` を意味し、括弧付きの `(a OR b c)` がサーバー側で
意味するものと同じです。OR を含む式は `+` や `-` で始められ（`-a OR b` は
`(NOT a OR b)` になります）、後ろに語のない `+` や `-` はエラーです。結果は
[`searchRaw()`](./api-reference.md#searchraw)、または `queryMode: 'boolean'` を
指定した `search()` に渡してください。

### simplifySearchExpression()

```typescript
function simplifySearchExpression(expression: string): {
  mainTerm: string;
  andTerms: string[];
  notTerms: string[];
}
```

検索式をクライアントの検索オプションで使用できる基本的な用語に簡素化します。

**パラメータ:**
- `expression` (string) - Web形式の検索式

**戻り値:** mainTerm、andTerms、notTermsを含むオブジェクト

**例:**
```typescript
import { simplifySearchExpression } from 'mygramdb-client';

const { mainTerm, andTerms, notTerms } = simplifySearchExpression('+golang tutorial -old -deprecated');
console.log(mainTerm);  // 'golang'
console.log(andTerms);  // ['tutorial']
console.log(notTerms);  // ['old', 'deprecated']
```

### hasComplexExpression()

```typescript
function hasComplexExpression(expr: SearchExpression): boolean
```

解析済みの式に OR ／ グループ化が含まれるか
——[`simplifySearchExpression()`](#simplifysearchexpression) では表現できない構文か
——を判定します。引数は元の文字列ではなく解析済みオブジェクトです。

**パラメータ:**
- `expr` (SearchExpression) - 解析済みの式

**戻り値:** 複雑な場合は`true`、単純な場合は`false`

**例:**
```typescript
import { hasComplexExpression, parseSearchExpression } from 'mygramdb-client';

hasComplexExpression(parseSearchExpression('+golang tutorial -old'));
// 戻り値: false (単純な式)

hasComplexExpression(parseSearchExpression('golang OR rust'));
// 戻り値: true (OR演算子あり)

hasComplexExpression(parseSearchExpression('+(tutorial OR guide)'));
// 戻り値: true (グループ化あり)
```

### toQueryString()

```typescript
function toQueryString(expr: SearchExpression): string
```

すでに解析済みの `SearchExpression` から MygramDB クエリ文字列を組み立てます。
`convertSearchExpression()` が解析後に行う低レベルの処理で、`parseSearchExpression()`
で得た `SearchExpression` を手元に持っている場合に直接呼び出せます。

**パラメータ:**
- `expr` (SearchExpression) - 解析済みの式

**戻り値:** MygramDBクエリ文字列

**例:**
```typescript
import { parseSearchExpression, toQueryString } from 'mygramdb-client';

const expr = parseSearchExpression('+golang -old');
toQueryString(expr);
// 戻り値: 'golang AND NOT old'
```

## クライアントでの使用方法

### 単純な式

OR演算子やグループ化を含まない単純な式の場合、`simplifySearchExpression()`を使用して用語を抽出します:

```typescript
import { MygramClient, simplifySearchExpression } from 'mygramdb-client';

const client = new MygramClient();
await client.connect();

// ユーザー入力を解析
const userInput = '+golang tutorial -deprecated';
const { mainTerm, andTerms, notTerms } = simplifySearchExpression(userInput);

// クライアントで使用
const results = await client.search('articles', mainTerm, {
  andTerms,
  notTerms,
  limit: 50,
});
```

### 複雑な式

OR演算子やグループ化を含む複雑な式の場合、MygramDB形式に変換します:

```typescript
import { MygramClient, hasComplexExpression, parseSearchExpression, toQueryString } from 'mygramdb-client';

const client = new MygramClient();
await client.connect();

const userInput = '+golang +(tutorial OR guide) -old';
const parsed = parseSearchExpression(userInput);

if (hasComplexExpression(parsed)) {
  // ブール式なので searchRaw() でそのまま送る。search() はクエリを
  // リテラルとしてクォートしてしまうため。
  const results = await client.searchRaw('articles', toQueryString(parsed));
} else {
  // 簡素化された用語を使用
  const { mainTerm, andTerms, notTerms } = simplifySearchExpression(userInput);
  const results = await client.search('articles', mainTerm, {
    andTerms,
    notTerms,
  });
}
```

### 自動検出

式のタイプを自動的に検出するヘルパー関数を作成します:

```typescript
import {
  MygramClient,
  hasComplexExpression,
  parseSearchExpression,
  simplifySearchExpression,
  toQueryString,
  SearchOptions,
} from 'mygramdb-client';

async function smartSearch(
  client: MygramClient,
  table: string,
  expression: string,
  options: SearchOptions = {}
) {
  const parsed = parseSearchExpression(expression);

  if (hasComplexExpression(parsed)) {
    // 複雑な式: ブール形式で送り、サーバー側のパーサーに解釈させる
    return client.search(table, toQueryString(parsed), { ...options, queryMode: 'boolean' });
  }

  // 単純な式: 用語を抽出してオプションを使用
  const { mainTerm, andTerms, notTerms } = simplifySearchExpression(expression);
  return client.search(table, mainTerm, {
    ...options,
    andTerms: [...(options.andTerms || []), ...andTerms],
    notTerms: [...(options.notTerms || []), ...notTerms],
  });
}

// 使用例
const results = await smartSearch(client, 'articles', '+golang +(tutorial OR guide) -old', {
  limit: 50,
  sortColumn: 'created_at',
  sortDesc: true,
});
```

## 例

### 例1: 単純なANDクエリ

```typescript
const expression = '+golang +tutorial +beginner';
const { mainTerm, andTerms, notTerms } = simplifySearchExpression(expression);

// mainTerm: 'golang'
// andTerms: ['tutorial', 'beginner']
// notTerms: []

const results = await client.search('articles', mainTerm, { andTerms, notTerms });
```

### 例2: 除外クエリ

```typescript
const expression = 'golang -advanced -deprecated';
const { mainTerm, andTerms, notTerms } = simplifySearchExpression(expression);

// mainTerm: 'golang'
// andTerms: []
// notTerms: ['advanced', 'deprecated']

const results = await client.search('articles', mainTerm, { andTerms, notTerms });
```

### 例3: ORクエリ

```typescript
const expression = 'python OR ruby OR javascript';
const query = convertSearchExpression(expression);

// query: '(python OR ruby OR javascript)'

const results = await client.searchRaw('articles', query);
```

### 例4: 複雑なクエリ

```typescript
const expression = '+backend +(golang OR rust) -php "best practices"';
const query = convertSearchExpression(expression);

// query: 'backend AND (golang OR rust) AND "best practices" AND NOT php'

const results = await client.searchRaw('articles', query);
```

### 例5: フレーズ検索

```typescript
const expression = '"hello world" +golang';
const { mainTerm, andTerms, notTerms } = simplifySearchExpression(expression);

// mainTerm: 'hello world'  // プレーンテキスト。search() が下流で一度だけクォートする
// andTerms: ['golang']
// notTerms: []

const results = await client.search('articles', mainTerm, { andTerms, notTerms });
```

> **注意**: フレーズの用語はプレーンテキストであり、事前にクォートされてはいません。
> `search()` が `mainTerm`/`andTerms`/`notTerms` をワイヤーに送る際にクォートするため、
> 二重にエスケープされることなくサーバーは `hello world` を完全一致フレーズとして扱います。

## 型定義

### SearchExpression

```typescript
interface SearchExpression {
  requiredTerms: string[];   // +でマークされた用語と、プレフィックスのない用語すべて
  excludedTerms: string[];   // -でマークされた用語
  requiredIsGroup: boolean[]; // requiredTerms と対応: そのエントリーがプレーンな語ではなく整形済みの (...) グループ
  excludedIsGroup: boolean[]; // excludedTerms と対応: そのエントリーがプレーンな語ではなく整形済みの (...) グループ
  rawExpression: string;     // 入力のうち OR ／ 括弧の部分（括弧の外に OR があれば入力全体）
}
```

## 実装の詳細

### 解析プロセス

1. **トークン化**: 式をトークン(用語、演算子、括弧)に分割
2. **正規化**: 全角スペースと文字をASCIIに正規化
3. **分類**: トークンを必須（`+` またはプレフィックスなし）と除外（`-`）に分類
4. **グループ化**: 括弧を解析してORグループを識別
5. **変換**: 解析された式をMygramDBクエリ形式に変換

### 制限事項

- ネストされた括弧は妥当な深さまでサポート
- 引用句は適切に閉じる必要がある
- OR演算子は両側にオペランドが必要
- 空の式やグループは許可されない

### エラーハンドリング

以下の場合、パーサーはエラーをスローします:
- 括弧のバランスが取れていない
- 引用符が閉じられていない
- OR演算子が誤って使用されている
- 式が空または無効

```typescript
import { parseSearchExpression } from 'mygramdb-client';

try {
  const parsed = parseSearchExpression('(unbalanced');
} catch (error) {
  console.error('Parse error:', error.message);
}
```

## ベストプラクティス

1. **ユーザー入力の検証**: 解析前に必ずユーザー入力を検証する
2. **適切なメソッドの使用**: 複雑さに応じて`simplifySearchExpression()`と`convertSearchExpression()`を使い分ける
3. **エラー処理**: 解析呼び出しをtry-catchブロックでラップする
4. **フィードバックの提供**: 検索で使用されている用語をユーザーに表示する
5. **エッジケースのテスト**: 空文字列、特殊文字、不正な入力でテストする

## パフォーマンスに関する考慮事項

- 単純な式(OR/グループ化なし)は`simplifySearchExpression()`を使用する方が効率的
- 複雑な式は完全なクエリ解析が必要で、処理が遅くなる可能性がある
- パーサーは軽量でリアルタイムのユーザー入力に適している
- バルク操作の場合、解析された式のキャッシュを検討する

## 高度なクエリ機能

### FILTER構文

MygramDBはフィールド値による結果のフィルタリングをサポートしています。各フィルタは独立した`FILTER`句として送信されます:

```typescript
const results = await client.search('articles', 'golang', {
  filters: {
    status: 'published',
    category: 'programming',
    lang: 'ja'
  }
});

// 生成されるコマンド:
// SEARCH articles golang FILTER status = published FILTER category = programming FILTER lang = ja
```

**重要**:

- 各フィルタのキー・バリューペアは独立した`FILTER key = value`句を生成します
- 複数のフィルタは`AND`で結合されず、独立した句として扱われます
- クライアントはC++クライアントとの一貫性と可読性のため3トークン形式(`FILTER key = value`)を使用します
- サーバーはコンパクト形式(`FILTER key=value`)もサポートしていますが、3トークン形式が推奨されます

### MySQL互換LIMIT構文

MygramDBはMySQL形式の`LIMIT offset,count`構文をサポートしています:

```typescript
// offsetとlimitを別々に指定する標準形式
const results = await client.search('articles', 'golang', {
  limit: 50,    // 取得する結果の数
  offset: 100   // 最初の100件をスキップ
});

// 生成されるコマンド: LIMIT 100,50 (MySQL互換形式)
```

**形式**:

- `LIMIT count` - offsetが0または未指定の場合
- `LIMIT offset,count` - offsetとlimitの両方が指定されている場合
- 未指定の場合のデフォルトlimitは1000

### SORT構文

ソートには`SORT`コマンドを使用します(`ORDER BY`ではありません):

```typescript
const results = await client.search('articles', 'golang', {
  sortColumn: 'created_at',
  sortDesc: false  // 昇順
});

// 生成されるコマンド: SORT created_at ASC
```

**オプション**:

- `sortColumn` - ソートするカラム名(空の場合は主キー)
- `sortDesc` - `true`でDESC(デフォルト)、`false`でASC

### 高度なクエリの組み合わせ

```typescript
const results = await client.search('articles', 'hello world', {
  andTerms: ['programming'],
  notTerms: ['deprecated'],
  filters: {
    status: 'published',
    lang: 'ja'
  },
  sortColumn: 'score',
  sortDesc: true,
  limit: 20,
  offset: 40
});

// 生成されるコマンド:
// SEARCH articles "hello world" AND programming NOT deprecated
// FILTER status = published FILTER lang = ja
// SORT score DESC LIMIT 40,20
```
