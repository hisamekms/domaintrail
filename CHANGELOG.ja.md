# 変更履歴

[English](CHANGELOG.md)

domaintrail の各バージョンの変更点です。形式は [Keep a Changelog](https://keepachangelog.com/ja/) に、バージョン番号は
[セマンティック バージョニング](https://semver.org/lang/ja/) に従います（1.0.0 より前は、マイナーバージョンでもモデルやコードに
影響する変更があります）。

**domaintrail を更新したら**、更新前から更新後までの各バージョンの **アップグレード手順**を古い順に読み、その手順に
従ってください。このファイルはパッケージに含まれています: `node_modules/domaintrail/CHANGELOG.ja.md`（英語版は
`CHANGELOG.md`）。

## [Unreleased]

### アップグレード手順

- `dt check --base --json` の利用側を、`decisions.review.declarations` の `schemaVersion: 5` に対応させてください。
  個別のルールへの問いを表す宣言の種類 `undecided` と、任意の `undecidedRules` 配列が加わります。
  `unknown` を検出するゲートでは、これらの宣言の追加や削除も検出対象になります。

### 追加

- コマンド・関数・状態について依頼者が保留した問いを `undecided` で記録できます。`dt show` は現在のルールと問いを並べて表示し、
  `dt ask` は現状を決定としてよいか確認します。`dt check --base` は対象の意味が変わったときに報告します。
- 生成されたコマンドの契約テストは、`requires`、`select` とそこから呼ぶモデル関数の比較をもとに、
  リテラル、数値の境界付近、同じ入力内の関連する値も試します。
- `dt show <function>` が、関数を `requires` から呼ぶコマンドなど、モデル内での直接・間接の利用箇所をテキストと JSON で表示します。
- 生成された契約テストは、コマンドが試した入力を一件も受理しなかった場合に、拒否理由ごとの件数と
  そのコマンドの `examples` キーを表示します。

- あるコマンドが作れる状態の値を、その状態のすべてのコマンドが引数にかかわらず拒否する場合、`dt check` が
  M070 で警告します。警告には、その値、値を作るコマンド、拒否する要求条件が表示されます。`dt guide M070` を参照してください。

### 変更

- `dt show` は関数のラベルを先頭に表示し、入力、取り得る結果、固定値を示します。ガイドでは、関数として書く
  業務上の判断や計算にラベルを付ける方法を説明します。
- 生成されたコマンドは、作成コマンドを含め、成功結果が実行可能な集約の不変条件に違反すると例外を投げます。
  `dt generate ts` を実行してください。レコードの保存後に不変条件を追加した場合は、保存済みのレコードを確認し、
  不変条件を満たす結果を返すコマンドで修復するか、新しい検査を導入する前に移行してください。
- モデリングガイドに、不変条件を見つけるための問い、ルールが成立すべき時点に応じた記述先、状態を持たない判断を
  関数で表す方法を追加しました。`requires` から判断を呼び出す例と、検証済みの値の扱い方も説明します。

## [0.24.0] - 2027-01-02

### アップグレード手順

- モデルで分岐結果に `null` を使うか、オプショナルなフィールドを消去する前に、ローカルツール、CI、
  エディター連携を含め、`dt` を実行するすべての場所をアップグレードしてください。`dt` 0.23.0 以前は `null`
  分岐を M009 で報告し、`changes field = null` をサポートしません。
- M028 は、結果を指定しない形式で書かれた遷移の到達不能な遷移元状態も報告するようになりました。そのため、
  モデルが未変更でも `dt check` が失敗することがあります。指摘ごとに経路を追加するか遷移元を修正してください。
  その状態が復元データや古いデータにだけ存在し、生成からのモデル化された経路がない場合は、`initial` として
  宣言してください。
- モデルを変更していなくても、新しい指摘を確認してください。エラー M061、M064、M065、M066 は、矛盾する
  型制約、要求条件、結果の制約または `ensures` を修正してください。警告 M062、M063、M067、M068、M069 は、
  定数条件、未読の引数、冗長なルール、重複する結果、または検証済み入力の未処理を確認して修正してください。
  警告で失敗する CI ジョブは、モデルが未変更でも失敗することがあります。そのジョブに依存する前に指摘を
  確認して解消してください。
- `dt fmt` を一度実行し、`.dt` ファイルに変更があればコミットしてください。オプショナルなフィールドアクセスは
  `?.` としてまとめて整形されます。
- 生成前に `dt check --for-generation` を実行し、報告されたエラーを修正してください。
- その後 `dt generate ts` を再実行してください。`domaintrail/testing` 0.24 は、0.23 で生成した契約テストを
  読み込み時に拒否します。`?.` を使わない既存モデルでは、生成ファイルで変わるのは記録されるバージョン番号だけです。
  モデルで `?.` を使っている場合は、生成された doc コメントと実行時の違反メッセージ内の空白も変わるため、
  それらのメッセージと一致するテストを更新してください。`null` 分岐はそのまま `undefined` として生成されます。
- `dt check --base --json` の利用側は、宣言差分の `schemaVersion: 4`、`compatibility` の `equivalent`、
  比較データ、および比較対象となる関数宣言に対応してください。
- `dt verify` は非推奨で、後のバージョンで削除されます。`dt check` に置き換える場合は終了コードの違いに
  注意してください。静的エラーは `verify` が 1、`check` が 2、構文エラーは 3 と 2、ソースがない場合は 1 と 3
  です。`dt check` は失敗するよう設定された未回答の判断項目がある場合にも 1 で終了します。`dt verify --help`
  を参照してください。

### 追加

- `dt check` が型や式の矛盾を検出します。M061 は、たとえば `amount > 10` と `amount < 5` のように、すべて
  同時には成立しない制約を報告します。M062 は評価箇所で常に真または偽になる条件を警告し、M063 は関数本体で
  読まれない引数を警告します。たとえば `s >= 80 || s < 80` は常に真です。証明できる内容だけを報告し、
  判断できない場合は指摘しません。
- `dt check` がコマンドルール間の矛盾を検出します。M064 は有効な遷移元状態に対して同時に成立できない要求条件、
  M065 は対象の不変条件を満たせない結果、M066 は `ensures` を満たせない結果を報告します。M067 は決して拒否
  しない要求条件、または選択されない結果を警告します。M068 は検証済み入力が複数の結果を選ぶ場合、M069 は
  要求条件を通過するのに結果が選ばれない場合を報告します。たとえば `amount > 10` と `amount < 5` の要求条件は
  矛盾し、`amount >= 0` と `amount <= 0` で選ぶ結果は 0 で重複します。具体的な入力を証明できる場合は指摘に
  含めます。判断できない場合は指摘しません。
- `dt check --base <ref>` は、変更された関数とルールについて、変更前後のテキスト、位置、結果が同じと証明されたか、
  入力例で異なるかを表示します。ルールの追加・削除、引数型の変更、未対応の演算、比較上限など、比較しなかった
  理由も示します。比較対象は両方のリビジョンで有効な入力に限られることがあります。変更関数を直接または別の関数を
  通じて呼び出す未変更ルールも、その関数の下に表示します。結果が同じと証明された呼び出しはまとめて数え、結果が
  変わった比較済みの呼び出しにはそれぞれ例を示します。
- `dt check --base <ref>` は、追加・削除された `emits` も一覧し、保証されていたイベントの削除は約束が弱まった変更として
  示します。イベントの追加は約束を弱めません。また、`changes` に残るフィールドの値指定がなくなる、`ensures` を削除する、
  イベントの発生回数の制約を緩めて以前より少なく、または多く発生できるようにする変更も報告します（例: `E` から `E?`、
  `E[1..*]`）。変更されたイベントの多重度を一覧し、JSON には追加フィールド `weakenedRules` を含めます。
- `? :`、`first`、`match` の分岐結果に `null` を指定すると、結果なしを表せます。少なくとも一つの分岐で結果型を
  決め、その型を `T?` のようにオプショナルとして宣言してください。オプショナル値、ガード、範囲のある値については
  [オプショナル値と範囲のある値](docs/guide.md#optional-and-limited-values)を参照してください。
- `changes field = null` はコマンドがオプショナルなフィールドを消去することを宣言し、生成される契約がその値を検査します。
  オプショナルでないフィールドでは M021 がフィールド名と修正のヒントを示します（`?` を付けてオプショナルにする、
  または空にできるリストなら `changes field = []` とする、など）。`dt show <Aggregate>.<command> --full` は、
  値がモデルで定められていないフィールドに `(value not stated)` と表示します。
- ガイドに、ドメイン層の外で生成ルールを再利用する方法と、契約と実装が食い違うときに誤っている側を直す方法を追加しました
  （[生成される TypeScript](docs/guide.md#generated-typescript)、[コマンドイベント](docs/guide.md#command-events)）。

### 変更

- 非推奨: `dt verify`。同じ静的検査には `dt check` を使ってください。
- `dt check --base --json` のベータ宣言差分は `schemaVersion: 4` になり、`compatibility` に `equivalent` が
  加わります。ルールの `comparison` 結果と、比較対象としての関数も出力されます。

### 修正

- `dt check --for-generation` は、生成時と同じコード、位置、メッセージでモデルエラーを報告します。また、
  未対応の正規表現など TypeScript ターゲットのエラー（G001）も報告します。
- `dt fmt` は、`address?.city` のようなオプショナルなフィールドアクセスをまとめて整形し、`address ?. city` と
  出力しなくなりました。`dt show` と JSON の式テキストも同じ空白の形式になります。
- M028 は、名前付き結果だけでなく、`command finish() Shipped -> Done` のような省略形の遷移でも到達不能な
  遷移元状態を報告するようになりました。

## [0.23.0] - 2027-01-01

### アップグレード手順

- `dt generate ts` を再実行してください。`domaintrail/testing` 0.23 は、0.22 で生成した契約テストを
  読み込み時に拒否します。生成ファイルで変わるのは、記録されるバージョン番号だけです。
- `dt mutate` を使っている場合は、再実行して新しい変異と判定の変化を確認してください。終了コードを使う CI ジョブは、
  モデルを変更していなくても失敗することがあります。`mutate.tests` の対象ファイルに、期待結果を自分で定めたテストを
  追加してください。生成されたスイートからは、そのスイートしか含まないファイルでもカバレッジが得られなくなります。
  [実践ガイド](docs/guide.md#mutation-testing-in-practice)を参照してください。
- テストで `modelBased` を呼び出すすべての環境で、アップグレード後と同じバージョンの `domaintrail/testing` を使ってください。

### 追加

- `dt mutate` は、記述された `requires` の条件を一つずつ `true` に置き換えます。式のない宣言済みのチェックや、
  すでに `true` の節は対象外です。変異が生き残った節については、選択されたテストのいずれかで元の条件に違反したかを報告します。
  コマンドの生成チェックを呼ぶテストが選択されていない場合、そのコマンドでスキップした節を通知します。通知はコマンドごとに一つで、終了コードには影響しません。
- `dt mutate --only Context.Aggregate` で集約のコマンドを、`--only Context.Aggregate.command` で一つのコマンドを選べます。
  `--changed <ref>` は新規および変更されたコマンドも選択し、削除された節を表示します。削除されたコマンドの節も表示対象です。
- モデル関数の比較境界の変異では、`<` と `<=`、`>` と `>=` をそれぞれ入れ替えます。三項演算子の条件全体が一つの比較式の
  場合は、括弧で囲まれていても対象外です。境界の変異が生き残ったら、境界値そのものをテストしてください。
  [変異テスト](docs/guide.md#mutation-testing-with-dt-mutate)を参照してください。

### 変更

- `dt mutate` は、生成された `register` で登録した契約テストとルールシナリオのケースをスキップします。
  モデルの変更に合わせて期待結果も変わり、判定に影響することがあるためです。
  生成されたケースを直接呼ぶファイルは `mutate.tests` の対象から外してください。
- `dt mutate` で生成された仕様を渡した `modelBased` のチェックは、モデルの変更に合わせて期待結果も変わるため、
  変更前のモデルで実行されます。このチェックは変異のカバレッジに含まれず、個別に生成が必要な変異では、その仕様を使う実行が
  対象外になります。どちらの変更も通常のテスト実行には影響しません。[実践ガイド](docs/guide.md#mutation-testing-in-practice)を参照してください。

## [0.22.0] - 2026-12-31

### アップグレード手順

- 最初の `first` 式または `@equivalentMutation` アノテーションを書く前に、ローカルや CI、プロジェクトの
  ロックファイル、エディター拡張を含む、`dt` を実行するすべての場所をアップグレードしてください。
  `dt` 0.21.0 以前は、どちらかを含む `.dt` ファイルを構文エラーとして報告します。また、`domaintrail.jsonc` の
  `mutate` キーも未知の設定キーとして拒否するため、この節を追加する前にそのファイルを読むすべての環境を更新してください。
- `dt generate ts` を再実行してください。`domaintrail/testing` 0.22 は、0.21 で生成した契約テストを
  読み込み時に拒否します。
- `dt fmt` を一度実行し、結果をコミットしてください。長い式のレイアウトが変わったため、実行しないと CI の
  フォーマット検査に失敗します。その後、生成ファイルに記録されるソース行番号を更新するため、もう一度 `dt generate ts` を実行してください。

### 追加

- 実験的な `dt mutate` は、モデル関数の変更をテストが見逃す箇所を見つけます。まず `domaintrail.jsonc` に `"mutate": { "runner": "bun", "tests": ["test/model/**/*.test.ts"] }` を設定し、`dt generate ts` の後に `dt mutate --only Context.function` を実行してください。
  `--changed <ref>` で Git リビジョン以降に変更した関数を選べます。[変異テスト](docs/guide.md#mutation-testing-with-dt-mutate)と
  [実践ガイド](docs/guide.md#mutation-testing-in-practice)を参照してください。
- `first { condition => result, …, else => fallback }` で、条件を優先順に試すルールを書けます。
  `dt check` は `? :` の連鎖にこの形式を提案します。dt 0.21.0 以前は `first` 式を含むファイルを読み込めません。
- 呼び出し側から見て否定しても影響がない場合、関数内にある、enum または union を対象とし Bool を返す match のケースに
  `@equivalentMutation("reason")` を付けられます。
  `dt mutate` は否定した変異も試し、確認用に注釈を報告します。

### 変更

- `dt fmt` が長い式を折り返し、条件をレビューしやすくなりました。再実行すると、長い式を含む `.dt` ファイルは
  新しいレイアウトで整形されます。
- `dt check` は、入れ子の `? :` 式の連鎖ごとに一度警告し、`first` を提案します。この警告は終了コードを変えません。

### 修正

- `ws` を 8.23.4 に更新し、`dt open` などが使う WebSocket サーバーのサービス妨害アドバイザリ GHSA-8862-65x6-997w と GHSA-25qv-j4h4-x525 を修正しました。
- Event Storming のキャンバスで、線は専用のトラックを使い、ノートやキャプションの背面に描画され、それらを
  横切らなくなりました。すべてのノートが配置され、例外の帯はその例外のノートだけを囲み、大きなキャンバスでは
  カメラ移動中の再描画が減りました。

## [0.21.0] - 2026-12-28

### アップグレード手順

- 0.21 で `dt generate ts` を再実行し、TypeScript を更新してください。0.20 で生成した契約テストも再生成してください。
  `domaintrail/testing` 0.21 はそれらのテストを読み込み時に拒否します。
- 型が保証されない入力は、生成された関数に渡す前に検証または変換してください。未宣言の値が生成された `match` に渡ると、
  コンテキスト関数、ルールの述語、コマンドの判定関数や、`match` を評価する不変条件・要求条件・結果の選択条件・事後条件の
  検査関数を直接呼び出したときに例外が発生することがあります。列挙型の型ガードを使うか、未知の入力を `Unknown` などの
  宣言済みのケースに変換してください。生成された `validate<Aggregate>Transition` は、不変条件の検査中の `match` の
  エラーを引き続き不変条件違反として返します。契約テストも、不正な `match` の値を引き続きポリシーの入力エラーや集約の
  不変条件違反として報告します。
- `dt check` が M011 で報告するモデル要素や関数の名前を変更してください。たとえば、`enum Action` が
  `ActionValues` を予約するため、`value ActionValues` と衝突します。
  別のコンテキストで以前は受理されていた `function Common(): Bool { true }` も、`Common` コンテキストを
  使っていなくても予約されたインポート名と衝突します。
- 自作のミューテーションテストなど、生成された TypeScript を解析または書き換えるツールを更新してください。
  列挙型の `match` とオプショナルな値の比較 `note == null` の生成結果から、変更箇所を抜粋します。

  ```ts
  // 0.20
  switch (action as Action) { /* cases */ }
  return !(note !== undefined);

  // 0.21
  const $0 = action as Action;
  switch ($0) { /* cases */ default: return $unexpectedMatch('Review.Action', $0); }
  return !(note != null);
  ```

  直和型の `match` では、以前の `reply.kind === 'Yes' ? true : false` に対し、対象を一時変数に代入し、
  最初のケースの後に `$1?.kind === 'No' ? false : $unexpectedMatch('Review.Reply', $1, 'kind')` を評価します。
  対象が複数の状態や種別を取りうる集約の `match` も、最後のケースを明示的に検査します。

### 追加

- 列挙型ごとに、宣言順の読み取り専用タプル `<Enum>Values` と型ガード `is<Enum>(value: unknown)` を公開します。
  型ガードは大文字・小文字を区別して完全一致を確認します。
- `domaintrail/testing` の `equivalent` は、指定した入力の全組み合わせで、同期的な純粋関数 2 つを比較します。
  成功時は件数を返し、結果に差があると例外を投げます。fast-check は不要です。
  `Action` を受け取り、`Approve` のときだけ真を返す生成関数 `Review.canProceed` の例です。

  ```ts
  import { equivalent } from 'domaintrail/testing';
  import { Review } from './generated/index.js';

  const input: unknown = 'Approve';
  if (Review.isAction(input)) console.log(Review.canProceed(input));

  equivalent({
      model: Review.canProceed,
      reference: (action) => action === 'Approve',
      inputs: [Review.ActionValues],
  });
  ```

### 変更

- 生成された `match` は、未宣言の列挙値や直和型のバリアントを受け取ると `Error` を投げます。複数の状態や種別を
  取りうる集約を対象にする場合は、想定外の状態や種別でも例外を投げます。以前は、列挙型では `undefined` を返し、
  直和型や集約では最後のケースの結果を返していました。
- 生成された検査関数や式は、オプショナルな箇所の実行時の `null` を `undefined` と同様に欠損として扱います。
  たとえば、本体が `note == null` の `isMissing(note: String?)` に実行時に `null` を渡すと、0.20 では `false`、
  0.21 では `true` が返ります。生成型は `string | undefined` のままで、入力も保持されます。
  この変更は欠損のみを扱います。
  数値フィールドに入った文字列、`NaN`、安全な整数の範囲外の値など、不正な入力は別途検証してください。
- モデルでは、型に互換性があれば、オプショナル同士やオプショナルと値のある型を `==` と `!=` で比較できます。
  たとえば `Int?` と `Int`、または `Int?` と `Decimal(2)?` を比較できます。両辺が欠損なら等しく、
  片方だけが欠損なら等しくありません。大小比較の前にはオプショナルな値の有無を確認してください。
- `domaintrail/testing` は、オプショナルなピア依存関係である fast-check を、必要なヘルパーが初めて使われたときに
  読み込みます。fast-check の ESM エントリを解決し、生成された契約テストと同じインスタンスを使います。

## [0.20.0] - 2026-12-25

### アップグレード手順

- 0.19 で生成した契約テストを使用している場合は、`dt generate ts` を再実行してください。契約テストは読み込み時に生成元の
  バージョンを検査し、`domaintrail/testing` 0.20 は 0.19 で生成されたテストを拒否します。
- モデル全体の `schemaVersion` が 1 から 2 に変わります。対象は `dt show --all --format json` の出力と、
  `domaintrail/unstable` の `checkModel` の戻り値およびその `model` です。バージョン 1 のみを受け付けるコードは、
  バージョン 2 を受け付け、`match` の式ツリーから `case.names` を読むように更新してください。ルールの節の `body` では、
  ケースのフィールドが `{"variant":"A"}` から、名前が 1 つなら `{"names":["A"]}`、
  まとめたケースなら `{"names":["A","B"]}` に変わります。ルール名を指定した `dt show --format json` と
  Live View のペイロード（`/api/state` または WebSocket）でも、ケースは同じ形式になります。

### 追加

- `match` はオプショナルでない列挙型の値を受け取れます。ケースには修飾なしの名前を使い、すべての値を 1 回ずつ列挙
  します。デフォルトのケースはありません。列挙型に値を追加すると、その値を扱っていない各 `match` で `dt check` が
  M009 を報告します。オプショナルな列挙型の値は、`action != null && match (action) { … }` のように先に `null` と比較
  してください。
- 同じ結果を返す列挙型の値、直和型のバリアント、集約の状態や種別は、`A | B => ...` でまとめられます。まとめたケースでは
  フィールドを束縛できません。集約を対象とする 1 つの `match` では、状態名か種別名のどちらか一方を使います。

  ```dt
  context Review {
    enum Action { Approve Revise Withdraw }
    function canProceed(action: Action): Bool {
      match (action) { Approve | Revise => true, Withdraw => false }
    }
  }
  ```
- 言語サーバーでは、ケースから列挙型の値の定義に移動したり、ケース内の参照や `Action.Revise` のような修飾付きの参照を
  検索したり、ケースから値の名前を変更したりできます。名前の変更は、宣言と参照に反映されます。
  まとめたケース内の個々の名前も更新されます。

### 変更

- Zed 拡張の文法が、まとめた `match` ケースの構文を解析できるようになりました。
- Live View に同梱する Lucide アイコンを 1.94.0 に更新しました。

## [0.19.0] - 2026-12-20

### アップグレード手順

- Node.js 22.22.2 未満の 22.x、24.15.0 未満の 24.x、または 23.x・25.x を使用している場合は、Node.js を更新してください。サポート範囲は
  `^22.22.2 || ^24.15.0 || >=26` になりました。22 系では 22.22.2 以降、24 系では 24.15.0 以降、または 26 以降を使用してください。
  サポート外の Node.js では npm が警告し、`engine-strict` が有効な場合は失敗します。

### セキュリティ

- セッションサーバーで使う `ws` を 8.23.2 に更新し、高重要度のアドバイザリ GHSA-37g9-w4hg-h9qr を修正しました。

### 変更

- ランタイム依存関係を更新しました。`langium` は 4.5.0、`vscode-languageserver` は 11.0.2、`chokidar` は 6.0.1 です。

## [0.18.0] - 2026-12-16

### アップグレード手順

- `dt check` を再実行してください。集約の作成から到達できる状態に終端状態へのグラフ上の経路がない場合は、M052 が警告します。
  意図的に状態を行き来できるライフサイクルなどで発生します。警告は終了コードに影響しません。集約内の `rule ... requires` で
  ライフサイクルの必須コマンドを宣言し、それを通らない経路がある場合にだけ M053 が発生します。
- `dt check --base --json` を利用するコードを更新し、比較が完了したときの `renameTracking` と `decisions.review.declarations`
  に対応してください。名前を変更した宣言や移動した宣言は、削除と追加の 2 件に代わって 1 件の
  対応関係として報告されることがあります。無効な `renamed from` / `moved from` 句があると、ベースとの比較が M054–M058 の
  エラー（終了コード 2）になることがあります。
- `renamed` と `moved` は引き続き名前に使えます。
- `dt generate ts` を再実行して、生成された契約テストのヘルパーを更新してください。

### 追加

- `dt show --all --format json` は、解決済みモデル全体を `schemaVersion: 1` の単一のベータ JSON 文書として出力します。
  `--all` や宣言名を指定した参照に `--rev <ref>` を付けると、現在のワークスペース設定を使ってブランチ、タグ、コミットの
  ソースを読み取れます。
- `dt check` は集約または種別ごとに、ガードを考慮せずにライフサイクルの経路を検査します。M052 は、到達可能で終端状態への
  グラフ上の経路がない状態を報告します。状態へのすべての経路でコマンドを必須にするには、集約内に
  `rule Name { requires State: command }` を宣言します。M053 は、必須コマンドを通らない最短経路を示します。
- `domaintrail/unstable` は、Cloudflare Workers などのランタイムでメモリ上のモデルを検査する非同期関数
  `checkModel(sources, configText?)` を公開します。ワークスペースからの相対パスをキーとするソーステキストと、任意で
  `domaintrail.jsonc` のテキストを渡すと、`{ schemaVersion, diagnostics, model }` が得られます。ファイルシステムは不要で、
  1.0 より前の互換性は保証しません。[ライブラリ API ガイド](docs/unstable-library-api.md)
- `renamed from OldName` または `moved from Old.Qualified.Name` で、Git のベースとの比較で同一とみなす宣言を指定できます。
  `dt check --base` は句を検証し、十分な根拠があれば対応関係を推定します。`--json` では、対応が確定しなかった候補も
  `renameTracking` に含まれます。LSP で対応する宣言の名前を変更すると句が追加されます。M059 は古くなった句を、M060 は有効な句で
  後継が宣言されていない永続イベントの消失を警告します。永続イベント以外の宣言から古くなった句を取り除くには、
  `dt fmt --base <ref> --remove-stale-renames` または LSP のクイックフィックスを使います。
- `dt check --base --json` は、宣言単位のベータ差分を `decisions.review.declarations`（`schemaVersion: 1`）に出力します。
  追加、削除、変更のほか、名前の変更や移動を、同時に行われた内容の変更とともに報告します。各項目には互換性の分類
  `compatibility`（`breaking`、`strengthened`、`relaxed`、`unknown`）と、その根拠 `basis` が含まれます。

### 修正

- 異なるコンテキストの生成済み契約テストヘルパーが互いをインポートしなくなりました。同じ出力ディレクトリのヘルパーは、
  入力型と任意値生成器のファクトリーを共通モジュールから読み込みます。

## [0.17.1] - 2026-12-06

### 追加

- `matches("...")` のパターンで、エスケープしたバックスラッシュの直後に正規表現のエスケープ文字が続く場合（`"^[^@\\s]+$"`
  など）、`dt check` が警告（M051）を出すようになりました。パターンは raw で、バックスラッシュは文字列のエスケープではないため、
  `\\s` は空白ではなく「バックスラッシュか `s`」に一致します。`\s` と書いてください。パターンが raw であることをガイドにも
  明記しました。

## [0.17.0] - 2026-12-03

### アップグレード手順

- `dt check` を再実行してください。以前は通過したモデルでも、`never` ルールによってポリシーのリアクションを配信できない場合は
  M049 エラー（終了コード 2）になります。ポリシーと配信を妨げるルールを確認し、モデルを修正してください。
- `dt show <command>` や `dt show <topic>` の詳細なテキスト出力を読むスクリプトやエージェント向けプロンプトには、
  `--full` を追加してください。既定のテキスト出力は要約です。`dt check` のテキストを解析する場合は、未解決と報告の両方が
  あるトピックの未解決行に報告件数が付く形式に対応してください（英語表示では `open` 行の `reported` 件数）。
- `dt ask --json` を利用するコードを更新し、必須の `rows` 配列を読み取り、`decisionQuestions` の各要素を
  オブジェクトとして扱い、`developer.pathNotes` に代わる構造化された `developer.readiness` を読み取ってください。
- `dt generate ts` を再実行して、生成された TypeScript コードと契約テストを更新してください。
- 言語バージョンは引き続き 1 なので、既存の `.dt` モデルの言語移行は不要です。`undecided`、`between`、`about`、`step`、
  `target`、`said` も引き続き名前に使えます。
- `dt ask --record` と `--asked` が使う新しい質問台帳は、既定でリポジトリの外に保存されます。保留した質問を質問票に戻すには
  `dt ask --revisit` を実行してください。保留中かどうかを自動で再確認する質問はまだ表示されません。

### 修正

- 生成される契約テストの任意値ジェネレーターが、不変条件に直接記述されたリスト長の範囲を使います。
  有効な入力の生成に繰り返し失敗した場合は、入力を拒否した不変条件名と `arbitraries` の上書き箇所を表示します。
  `3 == value.length` のように定数を左辺に置いた等式も、ドメインプリミティブの長さの範囲を絞り込みます。

### 追加

- `dt ask --asked` は、文面が同じで、識別子の変更箇所が紐付けの状態・紐付けの経路・イベント発行に限られる質問を記録済みとして表示します。
  依頼者が明示的に保留した判断は `undecided` で記録し、`dt ask --revisit` で再確認できます。
  保留した項目は未解決のままで、`open: "fail"` の対象です。

- **依頼者向けの質問票**で、`dt ask --record` を使って質問の識別子を記録できます。
  `--asked` で、新しい質問と記録済みで未解決の質問を区別できます。既定では、台帳はリポジトリ外にある
  ワークスペースの状態ディレクトリの `asked/<base>.json` に、基点ごとに保存されます
  （`--base` を省略すると `no-base.json`）。状態の保存先は `$XDG_STATE_HOME/domaintrail/` 配下です。
  `XDG_STATE_HOME` が未設定なら、macOS を含めて `~/.local/state/domaintrail/` 配下になります。
  Windows では `%LOCALAPPDATA%\domaintrail\state\` 配下です。
  `DOMAINTRAIL_STATE_DIR` で状態の保存先を変更するか、各フラグにファイルを指定できます。
  `--record` が成功すると、既定のファイルでも明示的に指定したファイルでも、標準エラー出力に
  `Recorded sheet N in <path>` を表示します。台帳は質問票の注記に使い、`dt check` はすべての未解決項目を引き続き報告します。

- 質問票は、後続処理によって結果が変わる場合に、操作完了時と後続処理完了後の両方を尋ねます。
  後続処理が実行されない場合は、配信ごとに処理自体の条件とルールによる拒否を区別します。
  `--asked` は、以前の質問の範囲に含まれる配信失敗を確認済みの範囲として示し、未解決の時点・結果の行を関連する以前の質問に結び付けます。
  関連する行には、その行が示す関係についての回答が必要です。
  開発者向けの欄には、質問に影響するモデル上の事実を表示します。

- `dt check --only-open` は診断と終了コードを維持し、未解決の判断だけをテキストまたは JSON で表示します。
  トピック内の判断がすべて回答済みでも、未解決の追加判断は JSON の `lines` 配列に含まれます。

- `never` ルールにより、途中で別のコマンドがコミットされてもポリシーのリアクションを配信できない場合、M049 が報告します。
  配信可能な経路が残るポリシーについては、`dt check --base` が配信可能な範囲の縮小を報告します。

- `rules.dependencies` を有効にすると、コマンドの依存関係を示す TypeScript ファイルが生成されます。
  `dt show <command>` で調整が必要になる可能性のあるコマンドの組み合わせとアダプター実装のヒントを確認できます。
  読み取り対象とそれを変更するコマンドは `--full` で表示できます。
  `dt check --base` または `dt show <command> --base <ref> --full` で依存関係の変更を確認できます。

### 変更

- `dt ask` は、後続処理で実行可否の条件が成立しなくなる場合に、未解決の開発者向けヒントを表示します。
  ほかに未解決の条件があれば質問票に残します。`--base` では、別の質問のために追加・変更したルールに由来する条件を示し、
  台帳に同じ質問がないまま解決した項目を宣言ごとにまとめます。
- `dt ask --asked` は、実行可否や結果の質問を絞り込んだ場合に、対応する以前の質問票の行が一つに定まれば参照を示します。
  質問は未解決のまま残り、同じ質問が複数の質問票にあれば最初の質問票を参照します。
  ルールテストを有効にしても台帳の適用範囲は変わりません。
- 質問台帳の形式は `dt-asked/2` です。記録先の台帳が別の形式の場合、`dt ask --record` は終了コード 3 で失敗します。

- `dt ask --json` に、識別子ごとに 1 件を含む必須の `rows` 配列を追加しました。
  `decisionQuestions` は文字列の代わりに行オブジェクトを含み、`externalReactions` の各行には
  `identity` が付きます。テキストの質問票では順序や配信経路が異なる同じ質問をまとめ、
  JSON と台帳にはすべての識別子を保持します。`developer.pathNotes` は `kind`、`subject`、`effect` を持つ
  `developer.readiness` に置き換わります。以前の質問に関連する行には `related to an earlier preview` の注記が付き、
  `related` と `covered` の件数が 1 件以上の場合は、それぞれ JSON の `totals` に表示します。
- 生成されるルールシナリオテストの診断に、対応するアダプターのフックやオプション、短い TypeScript の例、
  完全なアダプター例を掲載した `npx dt guide rule-scenarios` への案内を追加しました。
- 複数行のヒントは、`ruleScenarioSummary()` の `unsupported`、`modelGaps`、`unsupportedComparisons` と、
  `TestCase.skip`、`unsupportedReason()`、`adapter.report` に含まれます。未検証の節で失敗した場合は、
  頻度の高い理由を最大 3 件、件数付きで表示します。生成される `_register.ts` は `[unsupported]` の警告を出力し、
  スキップしたケースでは見出しだけを表示します。

- `dt show` はコマンドの契約と判断トピックを既定で要約します。`--full` でペイロード、生成された型宣言、
  依存関係の詳細、経路、ルールの根拠を表示できます。JSON には引き続き詳細が含まれます。
  トピックの要約には各項目の状態と不明な条件を明示し、追加判断の行に解決に至らなかったルールを表示します。
  紐付けの不足とスキップしたシナリオは「シナリオの注記」にまとめます。

- `dt check` のテキストでは、未解決と報告の両方があるトピックの未解決行に報告件数を表示します。
  ポリシーの配信範囲が縮小した場合は、失われた経路を最大 3 件表示し、残りの件数も示します。
  リアクション指定の変更で検討対象となる経路が増減した場合は、増減の向きと件数を表示します。
  指定の削除と配信ポリシーの変更は個別に表示し、経路に影響しない指定の追加は 1 行にまとめる場合があります。

- ルールが参加者の不在だけを判定する場合（例 `i == null`）、その参加者の作成コマンドは
  `commandRuleRefusals` の対象から外れます。作成によって `i != null` などの存在条件は成立し得ます。

## [0.16.0] - 2026-12-01

### 追加

- 同じルートに属する複数の集約インスタンスにまたがるルールを宣言できます。`never` は状態の共存や状態への遷移、
  フィールド値の変更を禁止し、`allow p.command while guard` は条件付きでコマンドを許可します。`settled` は
  保留中の処理が完了した時点の条件を定めます。一つのルールで `allow` と `settled` を組み合わせられます。
  チェッカーは不正なバインディング、成立しないガード、矛盾する節を報告します。ルールの読み下しは
  `dt show <Rule>`、`dt check --explain`、Live View で確認できます。
- `references order: OrderId -> Order unique` で相関を、`references orderId: OrderId -> Order from emitter`
  などでイベントのロールを宣言できます。ポリシーは単一対象への経路を推論するほか、`by order = orderId` で経路を
  選択し、`by order all` で全対象に配信し、`by application` で対象選択をアプリケーションに委ねられます。
  生成された決定関数は実際に発行したイベントのロールと作成時の代入を検査します。必須ポリシーの契約テストは、
  対象が候補に含まれることと、全対象への配信に漏れがないことを確認します。
- ポリシーからのみ起動するコマンドは `reaction command` または `reaction create command` で宣言します。
  判断の分析では直接起動の経路を除き、前提とした配信経路を報告します。チェッカーは、配信元ポリシーがない場合や、
  紐づけられたイベントストーミングでアクターまたは外部システムがコマンドを起動している場合に報告します。
  生成されたコンテキストは `reactionCommands` を公開します。
- `dt check` は未解決、報告、回答済みの判断を表示し、値が同じ場合、コミット時点、効果の未実行・重複、
  リアクションの欠落について検討すべき項目も示します。`dt ask` はトピックと実行順ごとに依頼者への質問を作り、
  開発者向けに不足情報を示します。`dt ask --json` には質問文と対象項目の ID が含まれ、`--lang ja` で日本語の
  質問を出力できます。`dt show <topic>` は指摘、根拠、不足情報を表示します。`--base <ref>` を指定すると、
  許可・拒否の変化、回答の消失、拒否理由の変化を優先して表示します。`rules.default` または `rules.contexts`
  で `off`、`questions`（既定）、`tests` を設定できます。`open: "fail"` で対象範囲内の未解決項目をエラーにできます。
- 生成された TypeScript は純粋な `holds<Rule>` 述語、節ごとの記述子、型付きの `ruleRefused` コンストラクターと
  `commandRuleRefusals` 一覧を公開します。ルールテストを有効にすると、`scenarios(adapter)` が実際の拒否理由、
  実行条件を満たす試行の成功、ポリシー配信と重複配信、対になるコミットを検査します。保留中の処理を完了する前後や、
  読み取りが重なる場合も扱います。検証できないケースを報告し、必要な証拠が得られない節はテストに失敗します。
  `dt guide rule-scenarios` を参照してください。
- 結果の契約に `changes field = expr` と `ensures { … }` を書けます。パラメーターや `before`、`after` を参照でき、
  `ensures` では `emitted.Event.field` も使えます。生成されたチェックは契約を検証し、列挙されていないフィールドの
  値が維持されることを確認します。生成されたコマンド専用の決定関数は事後条件を自動で検査し、違反時に例外を
  投げます。生成された契約テストには事後条件を検査する T7 が含まれます。
- 生成された `validate<Aggregate>Transition` は、観測した一つの遷移を、コマンドの実行可否、事前条件、結果の選択、
  事後条件、不変条件、イベント契約に照らして検証します。生成された仕様とアプリケーションのアダプターを使う
  モデルベーステストでは、到達可能なコマンド列と不正な試行を検査し、失敗例の縮小やシードとパスによる再現ができます。
  遷移、結果、検査項目のカバレッジは、検証済み、失敗、未検証、到達不能を区別し、JSON にも出力できます。
  `dt guide model-based` を参照してください。
- 式でオプショナルチェーン、null 合体演算子、三項演算子、リストリテラルとスプレッド、`map`、`filter`、`sum`、
  Int と正確な Decimal の算術演算、最近接偶数への丸め、直和型や集約の状態・種類を対象とする `match` が使えます。
  コンテキストには、同じコンテキストの集約を引数に取る関数を含め、型付きの純粋関数を定義できます。
- `dt migrate domain` は旧構文を変換し、不足する `changes` を補い、所有エンティティの同一性比較を維持します。
  ワークスペース全体の移行に成功すると、モデルの言語バージョンを `domaintrail.jsonc` に記録します。
  `generate.ts.domain` を設定すると `oxlint.domain.json` が生成され、対象のドメインコードに対して副作用を伴う
  インポート、時刻・乱数・I/O のグローバル API、安全でない型アサーションを検査できます。

### 変更

- 各結果の `changes` に、その結果で新たに存在する必須フィールドをすべて列挙します。作成時は `id` も含みます。
  新たに利用可能になるオプショナルフィールドは、列挙しなければ null から始まります。所有エンティティの等価性は
  全フィールドで判定し、生成された等価性関数、包含判定、一意性判定にも適用されます。生成された等価性関数は
  同じ参照なら即座に等しいと判定します。
- 生成されるコマンド関数型の末尾に `Command` が付きます。コンテキストはコマンド専用のコンストラクターを
  公開します。事前条件と結果の選択を検査し、フィールド値を推論できる宣言済みエラーを組み立てます。
  Int ベースの ID とドメインプリミティブのコンストラクターは、宣言済みの不変条件がなくても `Result` を返します。
- `dt check` と `dt generate ts` はモデルのエラーと実行上のエラーを区別します。2 回目以降の生成では
  TypeScript のエクスポートの差分を報告します。ルートを明示せずに配下のワークスペースの設定が見つかった場合、
  生成を停止して対象の指定方法を案内します。
- `dt guide` と `dt init` はモデルから始める共通の作業手順を案内します。`dt init --apply` は新しいワークスペースに
  エージェント向けの案内を書き込み、既存ファイルがある場合は追記内容を表示します。TypeScript 生成の設定がある場合、
  `dt show <Element>` は生成されたエクスポートの一覧を表示し、モジュールの欠落や古さを指摘します。

### 削除

- DSL の `and`、`or`、`not`、`implies`、`exists` と、コレクション・文字列操作の関数形式を削除しました。
  `length` という名前のフィールドへのドットアクセスも廃止しました。
- 生成コードの公開エントリーポイントから汎用コンストラクター `decide`、`decideNamed`、`decideByKind` を削除し、
  コマンド専用のコンストラクターに置き換えました。

### 修正

- 生成されたチェックは整数でない Int 値を拒否し、インライン Int フィールドや遷移の入力とイベントを検査します。
- 複数の遷移先を持つコマンドに対して、M029 と M030 は名前付きの結果への変換例を表示します。M006 は、
  遷移元ごとに遷移を一つにする場合と、選択条件で結果を分ける場合を案内します。

### アップグレード手順

1. 各ワークスペースで `dt migrate domain --dry-run` を実行して内容を確認し、ファイル引数を付けずに
   `dt migrate domain` を実行します。追加された `"language": 1` をモデルと一緒に保存してください。
   `changes` に追加された項目を見直し、モデルで値が決まる場合は代入式を記述します。変換できなかった箇所は
   次のように手動で置き換えます。

   - `ready and not blocked or override` → `ready && !blocked || override`
   - `p implies q` → `!(p) || q`
   - `exists(note)` / `!exists(note)` → `note != null` / `note == null`
   - `count(xs)`、`length(text)`、`matches(text, "r")` → `xs.length`、`text.length`、`text.matches("r")`
   - `all(xs, x => p)`、`any(xs, x => p)` → `xs.every(x => p)`、`xs.some(x => p)`
   - `contains(xs, x)`、`unique(xs, x => key)` → `xs.includes(x)`、`xs.unique(x => key)`
   - エンティティの同一性比較 `a == b`、`xs.unique()`、`xs.includes(e)` → `a.id == b.id`、`xs.unique(x => x.id)`、`xs.some(x => x.id == e.id)`
   - 作成または遷移で新たに必要になるフィールドの記載がない → 同名のパラメーターから値を取るなら `changes field = field`、実装で値を決めるなら `changes field` を追加

   一意性判定のキーがエンティティで、同一性を比較する場合は `key.id` を使います。`record.length` で参照する
   フィールドは `record.size` などに改名します。Int ベースの型で宣言した不変条件 `integer` や、生成名
   `check<Command><Aggregate>Ensures`、`<Aggregate>Transition`、`validate<Aggregate>Transition` と衝突する宣言も
   改名します。`TransitionViolation`、`TransitionValidation`、`EventContract` との衝突も解消してください。

2. 終了コードで分岐するスクリプトを更新します。成功時は両コマンドとも `0` を返します。

   - `dt check` のモデルエラー (`1` → `2`)
   - `dt check` のソース不足 (`1` → `3`)
   - `dt check` の設定エラー (`2` → `3`)
   - `dt check` で失敗扱いに設定した範囲内の未解決項目 (該当なし → `1`)
   - `dt generate ts` のモデルエラー (`1` → `2`)
   - `dt generate ts` のソース不足または出力先への書き込み拒否 (`1` → `3`)
   - `dt generate ts` の設定エラー (`2` → `3`)

   `dt check` の最終行を診断の要約として読んでいたスクリプトは、`dt check --json` の `.summary` を読むよう変更します。
   英語のテキスト出力では、件数、該当トピック、必要に応じた `next:` 行を含む `decisions:` ブロックが末尾に付きます。
   判断データは `.decisions.categories` から読めます。たとえば `dt check | tail -n 1` を
   `dt check --json | jq '{summary, decisions: .decisions.categories}'` に置き換えます。対象コンテキストに
   `{ "level": "tests", "open": "fail" }` を設定すると、対象範囲内の未解決項目で失敗します。`--base <ref>` を
   使った場合は、追加または影響を受けた未解決項目が対象です。報告行は終了コードに影響しません。

3. `dt check`、`dt generate ts` の順に実行して、TypeScript と設定済みの契約テストを再生成します。手書きの
   コマンド型と `declared` のキーを `AddItemOrder` から `AddItemOrderCommand` に変更します。
   汎用コンストラクターを生成された専用コンストラクターに置き換え、式で定義済みの事前条件の重複チェックを
   ハンドラーから削除します。

   ```ts
   // 変更前
   const add = decide<Shop.AddItemOrderDecision>(Shop.OrderShape, { Draft: addItem })
   // 変更後
   const add = Shop.decideAddItemOrder({ Draft: addItem })
   ```

   式のない事前条件や外部の結果選択は、第 2 引数に `{ checks: { externalRule: predicate } }` などで渡します。
   必須のエラーフィールドを推論できない場合は `rejects: { requirementName: buildError }` も指定します。
   Int ベースのコンストラクターは結果型として扱います。たとえばテストの `const id = makeOrderId(raw)` は
   テスト用ヘルパーで `const id = unwrap(makeOrderId(raw))` に変更し、アプリケーションでは `result.ok` で分岐して
   `result.value` を読みます。共通の不変条件が `this` を使う `match` を含む場合、`checkOrderCommon(common)` に
   集約全体を渡すよう変更します。開発版モデルの代入で M021 が出る場合は、`changes x = e` を `x` を持つ
   名前付きの結果に移し、各遷移先の型に `e` を合わせます。結果の契約でラムダ引数や `match` の束縛に `before`、
   `after`、`emitted` を使っている場合は、別の名前に変更します。

4. ルールを導入する場合は、`rules.contexts.<Context>` に `"tests"` を設定してシナリオを生成し、生成された
   テストランナーで `register(Billing.scenarios(adapter))` を登録します。解決済みモデルの JSON では、
   `rule.clauses[]` の各要素から `form` と `body` を読みます。開発版向けの読み取り処理では
   `read(rule.form, rule.body)` を `for (const { form, body } of rule.clauses) read(form, body)`
   に変更します。`allow` と `settled` を組み合わせたルールには 2 要素が入ります。

5. `never` 節としてモデル化したアプリケーションのガードでは、既存のエラーを生成された拒否理由に置き換えます。
   拒否したコマンド、ルール ID、ルートキーを渡し、API エラーへの変換にはルール ID を使えるようにします。

   ```ts
   // 変更前
   if (cancelled) return { ok: false, error: { type: 'OrderCancelled' } }
   // 変更後
   if (cancelled) return { ok: false, error: Billing.ruleRefused('Invoice.pay', 'Billing.CancelOrPay', orderId) }
   ```

   シナリオのアダプターでは、アプリケーションが実際に返したエラーと決定時の入力を監視コールバックに渡し、
   完了を待ちます。開発版向けのアダプターでは、直接渡していた `error` を次のように置き換えます。

   ```ts
   // 変更前
   await observe({ ...attempt, at: 'refusedAttempt', error: result.error })
   // 変更後
   await observe({ ...attempt, at: 'refusedAttempt', input, reason: { kind: 'domain', error: result.error } })
   ```

   コミットの観測にも実際の `input` を含めます。実行上の拒否は `reason: { kind: 'technical', reason }` で報告し、
   成功を確認する対照ケースでは回復可能な競合を再試行または吸収してコミットまで進めます。処理を完了した新しい
   比較対象と照合するには `netEffect(family, item)`、値が同じ場合を試すには `equalValueInput(command, family)`
   を提供します。呼び出しに含まれる明示的な入力をアプリケーションに渡してください。ルールと無関係なエラーでの
   拒否は検証の証拠に数えず、必要な証拠がどのケースからも得られない節はテストに失敗します。アダプターのフックと
   必要な証拠については `dt guide rule-scenarios` を参照してください。

## [0.15.0] - 2026-11-22

### 追加

- 集約の種類: `kind Name { … }` は、集約が作られたときに決まり生涯変わらない種類を宣言します。種類は、固有の
  フィールド、不変条件、コマンド（その種類の作成コマンドを含む）を持ちます。共通コマンドをその種類でどう処理するかは
  `on` ケースで決めます。集約は共通部分を持つ種類の直和で、継承ではありません。種類は共通のフィールド、不変条件、
  コマンドに追加するだけで、上書きはしません。共通コマンドの振る舞いは、そのコマンド自身に書くか、すべての種類の
  `on` ケースに書くかのどちらか一方です。ADR 0037 と `dt guide kinds` を参照してください。
- 種類に関する `dt check` のルール。M030（エラー）は次の場合に報告します。
  - 共通の振る舞いと種類の `on` ケースが混在しているか、`on` ケースのない種類がある
  - 共通コマンド以外のコマンドやファクトリーに対する `on` ケースがある
  - 共通の `create command` がある、または作成コマンドのない種類がある
  - `kind` という名前のフィールドがある、または状態と同じ名前の種類がある
  - 種類と状態の両方を持つ集約で、遷移の省略形を使っている

  M031（警告）は次の場合に報告します。
  - どの種類も何も宣言していない（readonly な enum フィールドで足ります）
  - すべての種類が同じフィールドを宣言している（共通のフィールドです）
  - すべての種類で同じ内容の `on` ケースがある（振る舞いは共通です）
  - どの種類からも到達しない状態がある
  - 種類を持たない集約が、enum フィールドの一部の値のときだけ任意フィールドを必須にしている（種類の形です）

  種類のフィールドは、その種類の中でだけ参照できます（M010）。変更できるのも、その種類のコマンドだけです
  （M021、M028）。
- 種類を持つ集約に対する生成 TypeScript。
  - 種類ごと、種類と状態の組ごとに、`kind` を付けた型を生成します。`PickupSite` はその種類の union です。
  - 種類ごとの判定関数 `is<Kind><Aggregate>` を生成します。
  - 種類のコマンドは、その種類の集約だけを受け取ります。
  - 種類ごとに処理する共通コマンドについては、種類をキーにした contract（`{ Store: …; Center: … }[S['kind']]`）と、
    種類ごとに 1 つの関数を持つ decision を生成します。decision は runtime に追加した `decideByKind` で実装します。

  `anyState<Aggregate>Commands` を通して別の種類のコマンドを呼ぶと、新しい `CommandNotForKind`
  （`{ type: 'CommandNotForKind', aggregate, command, kind, expected }`）を返します。種類は変わらないため、
  `CommandUnavailable` と違って後から通るようになることはありません。コマンド自身の型を通して別の種類で呼んだ場合は、
  呼び出し側の誤りとして例外を投げます。
- 日付と時刻の型（ADR 0038、`dt guide dates`）。
  - `Date`、`Time`、`YearMonth`、`DateTime`: タイムゾーンを持たない、暦や時計の上の値です。
  - `ZonedDateTime`: タイムゾーン付きの日時です。`2026-12-01T10:00:00+09:00[Asia/Tokyo]` のような RFC 9557 の
    テキストで表します。オフセットは、その時点でのそのタイムゾーンのオフセットと一致しなければならず、瞬間として
    比較します。
  - `TimeZone`: IANA のタイムゾーンです。等しいかどうかだけを比較できます。

  同じ型の値どうし、およびその型の文字列リテラルと比較できます。リテラルは `dt check` が検査します
  （`"2026-02-30"` は `Date` ではありません）。型の異なる値どうしは比較できません（M009）。タイムゾーンが分かる
  利用者のコードで変換し、結果をパラメータとして渡してください。TypeScript では、各型を正規形のテキストに型ブランドを
  付けた型（`PlainDate`、`PlainTime`、`PlainYearMonth`、`PlainDateTime`、`ZonedDateTime`、`TimeZone`）で表します。
  runtime は `parseDate`、`parseTime`、`parseYearMonth`、`parseDateTime`、`parseZonedDateTime`、`parseTimeZone`、
  `parseTimestamp`、`timestampOf` で値を作り、タイムゾーン付きの値のために `instantOf` と `zonedCompare` を持ちます。
  Temporal は同じテキストを読み書きできます。生成コードは Temporal に依存しません。
- `changes` にパスを書いた場合（`changes schedule.plannedDate`）、これまでは 2 つの構文エラーになっていました。
  今後は M021 が、代わりに書くべき内容とともに報告します。

### 変更

- `Timestamp` は JavaScript の `Date` ではなく、正規形のテキスト（`2026-11-22T09:30:00.000Z`、ミリ秒まで含む UTC）に
  型ブランドを付けた型として生成します。JSON や `structuredClone` をそのまま通り、`<` や `===` で比較できます。
  `Date` を `JSON.stringify` したときも同じテキストになるため、JSON で保存したデータはそのまま読めます。
- 種類のフィールドにも `readonly` を書けます。

### 削除

- 0.13.0 のライフサイクルセレクター（`readonly` の enum フィールドと `transitions for kind == E.X { … }`）を削除しました。
  種類が置き換えます。

### アップグレード手順

- **`Timestamp`**: TypeScript を再生成し、コンパイラが報告する箇所を次のように直してください。
  - `Timestamp` は `new Date()` ではなく、`timestampOf(new Date())` か `parseTimestamp(text)` で作ります。
  - 比較は `getTime()` ではなく、`<` や `===` で行います。
  - `t.toISOString()` は `t` に置き換えます。
  - 日付の計算をする箇所では `new Date(t)` を使い、`timestampOf(…)` で `Timestamp` に戻します。

  `Timestamp` のパラメータに値を渡すクロックは、`timestampOf(new Date())` を返すようにしてください。JSON で保存した
  データはそのまま読めます。ドライバが `Date` オブジェクトを返す保存先（日付型のカラムを持つデータベースなど）では、
  `Timestamp` を読み込む箇所で `parseTimestamp`（または `timestampOf`）を通してください。contract test の
  オプションで渡す例では、`Timestamp` を文字列で書きます。
- **`transitions for`**: 次のように書き換えてください。
  - `readonly kind: E` と `transitions for kind == E.X { on c { … } }` は、`kind X { on c { … } }` にします。
    enum は、ほかで使っている場合だけ残します。
  - 作成コマンドは、種類ごとに 1 つずつ、各種類の中へ移します。
  - enum の特定の値のときだけ持つフィールドは、その種類の中へ移し、`?` を外します。
  - 共通の outcome とグループの outcome を両方持っていた共通コマンドは、共通の outcome をすべての種類の
    `on` ケースに移します。

  実装では、種類ごとに処理する共通コマンドを、種類ごとに 1 つの関数を渡す `decideByKind` で実装します。生成される
  decision の JSDoc にも書かれています。
- **新しいキーワード**: `kind`、`Date`、`Time`、`YearMonth`、`DateTime`、`ZonedDateTime`、`TimeZone` です。
  これらと同じ名前の宣言は名前を変えてください。`kind` という名前のフィールドは、種類を持つ集約の中を除き、
  そのまま使えます。`transitions` はキーワードではなくなりました。
- **新しい生成名**: `<Kind><Aggregate>`、`is<Kind><Aggregate>`、`<Command><Aggregate>NotForKind`、runtime の日付と
  時刻の名前が増えました。`dt check` がこれらについて M011 を報告した場合は、宣言の名前を変えてください。

## [0.14.0] - 2026-11-18

### 追加

- 状態を持つ集約を受け取るコマンドごとに、生成 TypeScript が遷移元の状態から、そのコマンドを呼べる場所を導きます
  （ライフサイクルセレクターがある場合は種別ごと）。DSL の構文は増えていません。
  `can<Command><Aggregate>(aggregate)` は集約をコマンドの入力の型に絞り込み、`anyState<Aggregate>Commands(commands)` は
  どの状態の集約に対してもコマンドを呼べるようにします。遷移元でない状態で呼ぶと、コマンドを呼ばずに
  `CommandUnavailable` を返します: `{ type: 'CommandUnavailable', aggregate, command, state, expected }`
  （ライフサイクルセレクターがある場合は `kind` も）。この `type` は宣言したエラーの `type` と一致しないため、
  どのコマンドも扱うコードで、状態による拒否を区別できます。`available<Aggregate>Commands(aggregate)` は集約の状態で
  呼べるコマンドを返し、`<Aggregate>Availability` は遷移元の状態をデータとして持ちます。例えば `order` を手で
  絞り込む代わりに `Sales.anyStateOrderCommands(commands).cancel(order, params)` を使えます。ADR 0036 と
  ガイドの「Commands in any state」を参照してください。

### 変更

- キャストを経由して遷移元でない状態で呼ばれたコマンドは、その状態と遷移元の状態を示す `Error` を投げます。
  これまで `decide` は `TypeError` を投げていました。`decideNamed` のコマンドはこれまで判断を実行し、遷移元の
  状態のフィールドを持たない遷移先の集約を返していました。今後は判断を実行する前に例外を投げます。
- `decideNamed` は、状態を持つ集約を受け取るコマンドに対して 4 つ目の引数 `{ availability, command }` を受け取ります。
  この引数は型の上で必須です。ファクトリーと状態を持たない集約には不要です。availability にないコマンド名を
  渡すと、コマンドを組み立てた時点で例外を投げます。
- 生成モジュールは、ドキュメントコメントの中でだけ名前が出てくる runtime の補助を import しなくなりました。
  「Availability」のようなラベルで未使用の import が生成されることはありません。

### アップグレード手順

- TypeScript を再生成し、状態を持つ集約を受け取るコマンドの `decideNamed` 呼び出しそれぞれに、4 つ目の引数
  `{ availability: <Context>.<Aggregate>Availability, command: '<command>' }` を加えてください。生成される
  `<Command><Aggregate>Decision` の JSDoc に、そのまま使える引数が書かれています。例:
  `decideNamed<Sales.ShipOrderDecision>()(Sales.OrderShape, { shipped: 'Shipped' }, decision, { availability: Sales.OrderAvailability, command: 'ship' })`。
- 生成名 `<Aggregate>Availability`、`can<Command><Aggregate>`、`<Command><Aggregate>Unavailable`、
  `<Command><Aggregate>FromAnyState`、`<Aggregate>CommandsFromAnyState`、`anyState<Aggregate>Commands`、
  `available<Aggregate>Commands` が増えました。`dt check` がこれらについて M011 を報告した場合は、宣言の名前を
  変えてください。
- 遷移元でない状態で呼んだときの `TypeError` を捕まえていた場合は、新しい `Error` を捕まえるか、
  `anyState<Aggregate>Commands` を通して呼び `CommandUnavailable` を処理してください。

## [0.13.1] - 2026-11-13

### 修正

- Claude Code または Codex が実行形式エラー（`ENOEXEC`）で起動できない場合、`dt open` はコマンド、起動段階、
  OS、エラーコードとともに、実行ファイルの確認・再インストールや別のエージェント・エージェントなしでの利用を案内します。
  起動前の確認とコールドターンが対象です。Claude のウォームターンの起動失敗でも同じ診断をログに記録します。

## [0.13.0] - 2026-11-13

### 追加

- コマンドを持つコンテキストの生成 TypeScript に `commandErrors` を追加しました。
  `'<Aggregate>.<command>'` から、そのコマンドの `errors` と `requires … else` に宣言されたエラーの
  `type` 値を引ける、リテラル型付きの対応表です。宣言されたエラーがないコマンドには空配列が入ります。
  例えば `Sales.commandErrors['Order.confirm']` で判断時に起こりうるエラーを文書化できます。
  プリミティブのコンストラクターと検証済み型のファクトリーのエラーは含みません。
- `dt knowledge list` で設定済みナレッジストアを検索できます。`--query`、繰り返し指定できる
  `--about`・`--when`・`--kind`・`--origin` に加え、`--perspective`・`--session`・`--bookmarked`・
  `--retired exclude|include|only` で絞り込めます。新しい項目から並び、`--limit` と `--cursor` で
  ページを送れます。`dt knowledge show <id> --history` は項目と取得可能な過去の版を表示します。
  例: `dt knowledge list --query delivery --bookmarked --json`、`dt knowledge show kn_00000001 --json`。
  各コマンドの `--json` は、失敗時のエラーも含め、一つの JSON 文書を出力します。
- `dt knowledge edit <id>` は `VISUAL` または `EDITOR` で JSON 文書を開き、項目の `title`・`text`・
  `labels`・`about` を編集できます。`id` と `version` は変更しないでください。変更した内容の保存時は、
  開いたときの版を原子的に照合します。他の書き込みで項目が変わっていれば古い編集を拒否し、エディターを
  開き直すよう案内します。内容を変更せずに保存した場合、版も監査記録も変わりません。
- `dt knowledge retire <id> --reason replaced --replaced-by <id>` と `unretire` で廃止・復帰できます。
  `proposals`・`approve <proposal-id>`・`dismiss <proposal-id>` で廃止提案を扱えます。
  `delete <id>` は対話時に項目の ID とタイトルを示して確認し、スクリプトでは `--yes` が必要です。
  `restore <id>` はストアによる消去前に削除済み項目を復元できます。書き込みの実行者は files ストアでは
  既定で OS のユーザー名、Cloudflare ストアでは必須の `--actor <name>` で指定します。CLI の実行者名は
  自己申告で `cli:` を付けて記録され、Cloudflare Access で検証された ID ではありません。

### 変更

- ナレッジの修正時に項目の期待する版を指定できるようにしました。files と Cloudflare のストアは、古い版に
  基づく修正を項目や監査記録を変更せず拒否します。Cloudflare API は版の競合に HTTP 409 を返します。
  期待する版を省略した既存の呼び出しの動作は変わりません。

## [0.12.0] - 2026-11-11

### 変更

- 生成されるドメインエラーの `type` に BC 名を含めます（`Sales.EmptyOrder`）。ID やドメインプリミティブの
  `Invalid…` エラーも対象です。エラーの TypeScript インターフェース名は各 BC のモジュール内で従来どおりです。
- 生成イベントの `type` とコマンド結果の `events` のキーを `Sales.OrderPlaced` のような BC 修飾名にしました。
  異なる BC の同名イベントを一つのコマンドから発行できます。

### アップグレード手順

- TypeScript を再生成し、エラー生成、`type` による判定、エラー応答の処理を `EmptyOrder` / `InvalidOrderId` から
  `Sales.EmptyOrder` / `Sales.InvalidOrderId` のような BC 修飾名へ変更してください。生成契約テストも修飾名を
  期待します。コラボレーション API とナレッジ API のドメインエラーも修飾名で送受信します。API 独自のエラー名は
  従来どおりです。
- TypeScript を再生成し、イベントの値、`switch`、購読、コマンド結果のキーを BC 修飾名に変更してください。
  例: `{ 'Sales.OrderPlaced': { type: 'Sales.OrderPlaced', ... } }`。
- DomainTrail 外に保存したイベントは、旧い短い `type` を移行するか、読み取り時に正規化してください。
  DomainTrail の既存セッション outbox は読み取り時に正規化し、新規イベントは修飾名で保存します。

## [0.11.0] - 2026-11-10

### 追加

- `dt check --no-knowledge` は files ストアのナレッジ診断だけを省き、モデル・ストーミング・ジャーニーの検査を
  続けます。`dt check --scope dtes` はイベントストーミングの診断だけを報告しますが、`ref` の解決には `.dt`
  モデルを読みます。モデルの構文エラーで `ref` を検査できない場合や `.dtes` ファイルがない場合は失敗します。
  どちらも JSON 出力で使え、AI エージェントが編集中の範囲の診断を取得できます。

### 変更

- リポジトリの保守: コミットメッセージとステージ済みファイルを検査する commitlint と prek を追加し、`ws` を更新
  しました。

### 修正

- 生成された `_runtime.ts` の選択・リスト・Decimal のヘルパーが、`strict` と
  `noUncheckedIndexedAccess` を有効にした型チェックを通るようにしました。
- 別々のパッケージに生成したコンテキストの契約テストで、`@externalCheck` を持つコンテキストの任意値生成器を
  他のコンテキストから利用しても型チェックが通るようにしました。`contract` に必要な外部チェックは引き続き必須です。

### アップグレード手順

- この型エラーの回避策として `noUncheckedIndexedAccess` を無効にしたり、生成された契約テストを TypeScript の
  検査対象から外したりしていた場合は、domaintrail を更新して `dt generate ts` を再実行し、これらの検査を戻して
  ください。モデルが要求する外部チェックを渡したうえで、生成された契約テストを実行してください。

## [0.10.0] - 2026-11-10

### 追加

- **種類ごとの集約ライフサイクルと名前付きコマンド結果**（`dt guide kind-lifecycles`、ADR 0035）: 必須の
  `readonly` な enum フィールドで `transitions for` のライフサイクルを選べます。`initial` は開始状態を示します。
  `outcome` に名前を付けると、同じ状態へ至る結果にもそれぞれ遷移先・変更・イベントを定義できます。同じ状態から
  複数の結果がある場合は `select` 式で選びます。DSL で表せない判断には理由付きの `@externalCheck` を宣言
  できます。状態ビューは種類ごとに表示でき、`dt show` は有効な状態と結果を示します。
- **生成可能性の検査**: `dt check --for-generation` は、式のない自然言語の `select`・`requires`・
  `invariant` をエラーにします。`dt generate ts` は書き込み前にこの検査を実行します。外部チェックには型付きの
  実装口と生成された契約テストが必要です。
- **共同イベントストーミングの進め方**: 配布できる Big Picture と Design Level の例、任意の
  `dt check --storming-level design-level` の助言、ジャーニーが進んだ後に Design Level の範囲を選ぶ案内を追加
  しました。アクターが発行するコマンドの `on Event` で、ポリシーを置かずに イベント → アクター → コマンド を
  表せます。
- **プロジェクト共有のナレッジのブックマーク**: files と Cloudflare の両ストアで印の付け外しと絞り込みができ
  ます。修正・抽出・廃止後も印は残ります。独立したナレッジ画面では検索できる一覧と操作可能な詳細を並べて
  表示し、キャンバスを見ながら読むためのサイドバーも残します。
- **`dt open`・`dt collab`・`dt agent` で Codex に対応**: `--agent codex` を指定でき、承認済みの外部パス
  の読み取り専用コピーも利用できます。Claude Code 向けの `agent.run.allowedTools` の個別規則は Codex では
  利用できません。
- **AI 向けの `dt init`**: プロジェクトの証拠と未決定事項を含む配置案を、対話なしでテキストまたは版付き JSON
  で返します。`dt init --apply` が `domaintrail.jsonc` を作るのは、既存モデルのない新規の単一パッケージだけ
  です。既存の設定とソースは保持します。モノレポでは生成 TS の所有先を決めてから設定を編集します。独立した
  複数製品は別々のルートが必要です。

### 変更

- チャットでは人の回答が AI の質問の後に、その回答を受けて再開した AI の作業がさらにその後に表示され、
  スレッド線でつながります。メッセージの入力中は、1 文字ごとにページ全体とチャット欄を再描画しなくなりました。
- Design Level では、同じ時点に複数レーンで現れるコマンドやポリシーを一つだけ描き、各レーンのイベントへ
  線をつなぎます。例外の分岐イベントが設計上の線ですでにつながる場合は、重複する分岐線を省き、選択できる
  ラベルは残します。

### 修正

- Solo の AI 作業カードへの返信操作を、そのカードに固定し、ホバー・フォーカス・タッチで見つけられるように
  しました。
- コマンドの処理担当が未決定の場合は「何が処理する？」と尋ねます。発行者については引き続き誰が行うかを
  尋ねます。Codex は、案内に表示される末尾のスラッシュ付きパスでも、承認済み読み取りコピーの一覧を取得
  できます。

### アップグレード手順

1. **生成前にモデルの判断を確認します。** 遷移先が一つの従来のコマンドは引き続き使えます。
   `Pending -> Approved | Rejected` のような複数の遷移先は、結果に名前を付けるまで生成できません。
   コマンド直下の `changes` と `emits … when` を該当する結果へ移し、競合する結果のそれぞれに `select`
   を書きます。例:

   ```dt
   // 変更前
   command review() {
     Pending -> Approved | Rejected
   }
   // 変更後: 実際に使える判断材料をモデルに合わせて指定する
   command review(approved: Bool) {
     outcome approved: Pending -> Approved
       select { approved }
     outcome rejected: Pending -> Rejected
       select { not approved }
   }
   ```

   式のない `requires`・`invariant` には、実行できる式か理由付きの
   `@externalCheck("この判断が外部にある理由")` が必要です。この注釈は検査の義務を示すだけで、検査を実行しません。
   `dt check --for-generation` で残る問題を調べます。種類ごとのライフサイクルには、必須で `readonly` の
   enum セレクター、適用される `initial` 状態、`transitions for` グループを追加します。詳しくは
   `dt guide kind-lifecycles` を参照してください。
2. **外部での検査を実装し、生成されたテストを実行します。** 外部チェックには生成された型付きの実装口が必要
   で、`generate.ts.tests` で契約テストを有効にします。無効な場合は生成が失敗します。モデルの変更後に
   `dt generate ts` を実行し、名前付き結果に合わせて実装を更新して、生成されたテストを実行します。モデルを
   変更していない場合も再生成してください。0.9 で生成された契約テストは、別のマイナーバージョンでは読み
   込めません。
3. **Cloudflare のナレッジストアを使う場合**は、テンプレートの README の Upgrade 節に従い、
   `0004_bookmark.sql` を適用して新しい Worker とページをデプロイします。既存の項目には印が付きません。
   files ストアの移行は不要です。

## [0.9.0] - 2026-11-07

### 追加

- **追う**（`docs/live-view.md`、ADR 0026 の付録）: 読む人のカメラを動かすのは、読む人自身と読む人が追っている相手だけ
  です。AI はアプリバーの AI の状態の左の ○ / ◉ か、参加者の一覧の AI の行から追います。追っている間は、
  実行の変更を（それを描くビューで）画面に入れます。AI への依頼（AI 宛てのメッセージ、回答、選択、ファシリテーター
  の AI に送る、自分の提案の承認）を送ると、送った人のページでだけ AI を追い始めます。参加者はその行から追い、
  その人のいるストーミング・レベル・タイムライン・例外のレイヤーを開いて、その人のキャンバスに映っている範囲に合わせま
  す。読む人自身の操作で追うのをやめます。追う相手は一度にひとりで、その人の色の細い枠で示します。参加者の在席にカメラ
  の範囲が加わりました。
- **解決済みのホットスポットを隠す**（ADR 0032 §10）: イベントストーミングの 絞り込み の「解決済みを表示」で、
  既定はオン、見る人ごとです。オフにすると解決済みのホットスポットとその線を描かず、その場所は空けたままにします — 付
  箋は動きません。それが付いていた付箋の角（「k/n」の左）には緑の ✓ が残り、マウスを乗せると決まったことを示し、
  押すとそのホットスポットを選びます。付箋の詳細は絞り込みにかかわらずそのホットスポットをすべて並べます。
  `dt export svg --resolved-hotspots hide` も同じに描きます。ビューが描いていない要素へ移るとき（パレット、
  `#select=` のリンク、ナレッジ、詳細、チャットの参照、実行の印）は、先にそれを表示してから選びます。
- **ナレッジの廃止**（ADR 0031 §12）: 当てはまらなくなったナレッジは、消さずに廃止します — 本文・出典・版は残ります。
  理由（置き換わった（置き換えるナレッジとともに）、当てはまらなくなった、誤り）は付けても付けなくてもよく、
  10 秒間元に戻す が出て、廃止を取り消す で戻せます。廃止したナレッジは一覧・付箋の詳細・点から外れ（廃止も表示 で薄く
  表示）、AI はもう読みません: 回答役と実行役は `dt mcp --without-retired` を起動し、抽出役には廃止したナレッジの見出
  しと理由だけを渡します。**AI は提案し、人が決めます**: 抽出役と実行の見直し（後述）が、廃止や廃止の取り消しを理由と
  根拠を添えて提案し、ナレッジの一覧の先頭の 廃止の候補 に並べます（承認 / 却下。チャットには出しません）。
  却下した提案は、新しい根拠がない限り再び出ません。AS-IS のナレッジを TO-BE と違うことを理由に提案することはありませ
  ん。Worker のページでも廃止し、候補を決められます。
  `dt mcp` の `knowledge_for_element` と `knowledge_search` は `include_retired` を受け付けます。`files` のストアはナ
  レッジのファイルに `retired:` を書き、提案を `knowledge/proposals/` に置きます。`cloudflare` のストアに
  は Worker の migration 3 が要ります（アップグレード手順を参照）。
- アプリバーの中央の **探す**（`docs/live-view.md`）: 検索欄の形のボタン（🔍 探す ⌘K、Mac 以外は Ctrl K）で、
  どちらの世界でも同じ場所にあり、⌘K と同じパレットを開きます。何も打たなければ選んでいる付箋への操作と最近選ん
  だ 5 件、打てば合う操作と、両方の世界で見つかったもの — すべてのストーミングの付箋と、ドメインモデルのコンテキスト・
  要素・コマンド・状態 — を世界ごとに件数付きで並べます。照合するのはラベルと名前（ID）だけで、一致、前方一致、
  部分一致、名前だけの一致（印を付けて名前を表示）の順です。各 8 件で、残りは「ほか n 件」。`ref` でモデルの要素を指す
  付箋には、その要素を下に吊るします。選ぶとそこへ移り、隠しているもの（レベル、例外、主な流れ、絞り込み、
  絞ったコンテキスト、カタログの絞り込み）を外して、外したことを少しの間示します。
- **実行の終わりの見直し**（`dt guide session`、ADR 0034）: ストーミングを変えた実行は、終わる前に見直します — ま
  ず dt のルールが差分を調べ（付箋はそのままでホットスポットだけ解決した、ホットスポットを開いたまま付箋を変えた、
  前のラベルや名前がほかの付箋に残っている、ほかの付箋と同じラベルの付箋を足した）、続いて同じ実行のもう 1 ターンで、
  変えたものの周り（それへのホットスポット、関係 1 つ先、それについての決定とルール。AS-IS と廃止したものは除く）
  を AI が見て、依頼の範囲で食い違いを直し、直さないものは理由を述べます。実行カードは 見直し — 見つけたもの・直したも
  の・残したもの — を示し、残りがある間はファシリテーターに 見直しを頼む が出ます。見直しがナレッジとの食い違いを見つ
  けると次の抽出に食い違いとして渡し、当てはまらなくなったナレッジは 廃止の候補 にします。改名した付箋のナレッジは新し
  い名前に付け替えます。既定でオンで、`agent.run.review: false` でオフにします。

### 変更

- **`reads` は判断する者の行に書きます**（ADR 0032 §9。アップグレード手順を参照）: ポリシーは見るリードモデル
  を `reads` に書き（「〜が起きたら、〜を見て、〜を出す」）、ポリシーが発行するコマンドには `reads` を書きません
  （**S030**。ヒントがそのポリシーを示すエラー）。ポリシーが発行するコマンドはひとつです（**S031**。エラー: ポリシーを
  コマンドごとに分ける）。`dt fmt` はポリシーの句を `on`、`reads`、`issues`、`by` の順に並べます。
  `dt migrate dtes` は 0.8 の `.dtes` も書き換え、ポリシーが発行するコマンドの `reads` を、コメントとともにそのポリ
  シーへ移します。
- **デザインレベルではリードモデルを、それを見る者の前に描きます**: リードモデル → ポリシーの付箋（どちらのレイアウト
  でも、イベントとポリシーの間にリードモデルの列）で、リードモデル → コマンドではなくなりました。`reads` の線はどれも
  「「B」は「A」を見て判断する」と示します。
- **イベントストーミングのキャンバスはタイムラインを載せ、例外はその上のレイヤーになりました**（ADR 0032 §11、
  `docs/live-view.md`）: パンくずはストーミング › すべて か主な流れ 1 本です（すべての段階を通る幹がひとつの主な流れ。
  主な流れがひとつのストーミングには選ぶものがありません）。主な流れ 1 本は すべて の配置のまま描き、ほかの主な流れと
  そこから分かれる例外はその場所を空けて描きません — 付箋は動きません。何も描かない段階は枠を破線で残します。
  パンくずの横のトグル ↳ 例外（例外のピンクで、件数付き）が例外を含める（既定）か含めないかを決め — これまでの「例外を
  表示」で、絞り込み からは外れました — その ▾ で例外をひとつ強調します: その道筋は濃いまま、ほかは薄くなり、
  何も動きません。キャンバスの例外のレーンのラベルでも強調できます。強調は選択に近いもので、覚えず、追う相手にも伝わら
  ず、印刷もしません。× か 2 度目の Escape か、キャンバスの空いたところを押すと終わります。ナビゲーターの行も同じキャ
  ンバスを示します: 段階の行はその枠を画面に入れ、主な流れの行はそれをキャンバスに載せ、例外の行はそれを強調します。
- **`dt export svg`**（アップグレード手順を参照）: `--timeline <ID>` は主な流れ 1 本を、そのどのタイムラインの ID でも
  受け付け、すべての流れの配置で描きます。`--exceptions include|exclude`（`show` と `hide` も旧名として受け付けま
  す）。見出しは すべて か主な流れと、例外を含む / 例外なし を示します。
- **実行の変更でカメラは動かなくなりました**（AI を追っているときを除く）: 印とバー（「ほかに n 件の変更 →」）
  が場所を示します（これまでは画面に印がひとつもないときに動いていました）。
- **AI** は、ホットスポットに答える決定をしたら、付箋を変え、ホットスポットの解決も書きます。
- **狭いウィンドウのアプリバー**: 40rem より狭いとワークスペースの名前を消し、探す は虫眼鏡だけになります。
  スマートフォンの幅では、ブランドの名前、抽出のスイッチ、AI の状態の文字も消します。

### 削除

- ポリシーが発行するコマンドの `reads`: エラー（S030）になり、`dt migrate dtes` が移します。
- **段階のビューと例外のビュー**: 段階はキャンバスの枠、例外はレイヤーの上で強調するものになりました。
  `dt export svg --stage` はなくなり、`--timeline` は例外を受け付けなくなりました（アップグレード手順を参照）。

### 修正

- 実行中に dt が `domaintrail.journey.json` を書くと（ファシリテーターのジャーニーの操作、依頼の承認、インタビューの要
  旨の確定）、実行がエージェントのエラーで失敗し、再起動するまで以後の実行を受け付けなくなっていました。
  実行がエージェントの変えたファイルを調べるときに、このファイルを除きます。
- ⌘K が付箋をその種類やストーミングで照合しなくなりました: ストーミングの名前の語（「注文から入金まで」の「注文」）
  で、そのストーミングの付箋がすべて出ていました。

### アップグレード手順

ポリシーが発行するコマンドに `reads` がある、またはポリシーが複数のコマンドを発行する 0.8 の `.dtes` は検査を通らなく
なります。各段階をレビューできる差分にするため、先にコミットしておきます。

1. **`reads` をポリシーへ移します:**

   ```sh
   dt migrate dtes --dry-run   # 移すものと残るものを示す
   dt migrate dtes             # その場で書き換える。残るものがあれば 1 で終わる
   ```

   ちょうどひとつのポリシーが発行するコマンドの `reads` を、コメントとともにそのポリシーへ移します:

   ```dtes
   // before (0.8)
   command IssueInvoice "請求書を発行する" {
     reads OrderTotal // 合計を見て請求額を決める
     handledBy Invoice
     emits InvoiceIssued
   }
   policy BillConfirmedOrder "注文が確定したら請求する" {
     on OrderConfirmed
     issues IssueInvoice
   }
   // after (0.9)
   command IssueInvoice "請求書を発行する" {
     handledBy Invoice
     emits InvoiceIssued
   }
   policy BillConfirmedOrder "注文が確定したら請求する" {
     on OrderConfirmed
     reads OrderTotal // 合計を見て請求額を決める
     issues IssueInvoice
   }
   ```

   残ったと示されるものは手で直し、もう一度実行します:
   - **S031**。複数のコマンドを発行するポリシー（そのコマンドの `reads` はそのまま残ります）: コマンドごとのポリシーに
     分け、それぞれ同じイベントに `on` します。

     ```dtes
     // before: S031
     policy BillConfirmedOrder {
       on OrderConfirmed
       issues IssueInvoice, RequestShipment
     }
     // after
     policy BillConfirmedOrder {
       on OrderConfirmed
       issues IssueInvoice
     }
     policy ShipConfirmedOrder {
       on OrderConfirmed
       issues RequestShipment
     }
     ```

   - **S030**。複数のポリシーが発行するコマンドの `reads`（それぞれには写しません）: それを見るポリシー — どれも見るな
     らそれぞれ — に書き、コマンドから消します。

     ```dtes
     // before: S030
     command RemindPayment {
       reads Unpaid
       handledBy Invoice
       emits PaymentReminded
     }
     policy RemindWhenOverdue {
       on PaymentOverdue
       issues RemindPayment
     }
     // after（RemindPayment を発行するもうひとつのポリシーも Unpaid を見るなら、そちらにも同じく）
     command RemindPayment {
       handledBy Invoice
       emits PaymentReminded
     }
     policy RemindWhenOverdue {
       on PaymentOverdue
       reads Unpaid
       issues RemindPayment
     }
     ```

   0.8.0 と同じく、誰も決めていないことは推測しません: そのポリシーに開いたホットスポットを付けて尋ねます。
2. **`dt fmt` を一度実行し**、別にコミットします: ポリシーの句を `on`、`reads`、`issues`、`by` の順に並べます（アク
   ターの `by` を持つポリシーは `by` が最後になります）。
3. **`dt export svg --stage <ID>`** はエラーになります: 外せば段階の枠を含むすべての流れを描きます。主な流れを描くな
   ら `--timeline <ID>` にします。例外の ID を `--timeline` に渡すのもエラーです: すべての流れ（既定で例外を含む）
   を描きます。`--exceptions hide` / `show` はそのまま使えますが、`exclude` / `include` と書きます。
4. **ナレッジの `cloudflare` ストア**: Worker の migration `0003_retirement.sql` を当て、新しい Worker をデプロイし直
   します。手順は Worker の README（`dist/knowledge-worker/README.md`）の Upgrade のとおりです: 新しい `worker.js`・
   `page/`・`migrations/` を写し、`npx wrangler d1 migrations apply knowledge --remote`、`npx wrangler deploy`。
   デプロイするまで 廃止する と廃止の候補は 404 になります。`files` のストアは何もしなくてかまいません。
5. `dt generate ts` で**生成し直します**: 生成された契約テストは、マイナーバージョンの違う domaintrail では読み込みに
   失敗します。
6. **設定**: 変えるものはありません。`agent.run.review` が新しくでき、既定でオンです（ストーミングを変えた実行
   に 1 ターン加わります）。見直しをやめるなら `false` にします。Live View が覚えているストーミングの表示の選び方は読
   み替えます: 段階はすべての流れ、例外のタイムラインは例外を含むすべての流れ、「例外を表示」のオフは例外を含めない、
   として読みます。

## [0.8.1] - 2026-11-06

### 修正

- 実行中に `files` のナレッジストアが `knowledge/` に書き込むと（抽出、人による修正や削除、掃除）、実行がエージェントの
  エラーで失敗し、再起動するまで以後の実行を受け付けなくなっていました。実行がエージェントの変えたファイルを調べるときに
  このディレクトリを除き、エージェントには編集させません: エージェントはナレッジを dt を通して読みます。

## [0.8.0] - 2026-11-06

### 追加

- **セッションのナレッジ**（`dt guide knowledge`、ADR 0031）: セッションで話されたこと・わかったこと（なぜか、どの
  くらいの頻度か、誰が言ったか、AI が調べてわかったこと）を、`.dtes` や `.dt` とは別に 1 件ずつ、関係する付箋に
  結び付けて残します。1 件のナレッジは見出し（短い 1 行）、Markdown の本文（画像も）、ラベル（`when` AS-IS /
  TO-BE、`kind`、`origin` 発言 / 合意 / 調査 / 推測、任意の `perspective`）、関係する付箋（`about`）、各メッセージの
  短い引用を添えた出典、版、食い違うナレッジを持ちます。
  - **セッション中の抽出**: AI の 3 つ目の役割、抽出役（`agent.extract`: `model`・`gateModel`・`timeout`・`effort`。
    ツールなし）が、話のすぐ後にナレッジにします。人のメッセージの後 30 秒発言がないとき、AI が答えるたび、終わる
    ときで、多くても 1 分に 1 回です。強いモデルは抽出することがあるときだけ動くよう 3 段階で進めます: 明らかに何も
    ないメッセージだけならモデルを使わずに止め、次に軽いモデル（既定は Haiku）が発見があるかを判断します。新しい
    ナレッジと出典の追加はすぐに反映し、更新と食い違いは次の抽出が同じ判断をするか話が落ち着くまで保留して、
    終わるときに残っていれば捨てます。抽出ごとに各段階の結果とコストを記録します。
    `knowledge.extraction.enabled` を有効にしない限りオフで、ファシリテーターは Live View のアプリバーの 💡 で
    セッションごとに切り替えます。
  - **2 つのストア**（設定のセクション `knowledge`: `store`・`project`・`url`・`extraction`）: `files`（既定）は
    ワークスペースの `knowledge/` に 1 件 1 ファイルの Markdown で、git に残ります。`cloudflare` はパッケージに同梱の
    テンプレート（`dist/knowledge-worker/`: D1・R2・Cloudflare Access。その README がデプロイとアップグレードの
    手順書）からデプロイする Worker で、個人情報が話に出うるプロジェクト向けです。dt は Access のサービストークンを
    `DOMAINTRAIL_KNOWLEDGE_CLIENT_ID` と `DOMAINTRAIL_KNOWLEDGE_CLIENT_SECRET` から送り、`knowledge.url` と
    `knowledge.project` は承認の要るセキュリティ上の設定です。`dt check` は読めないナレッジのファイル（K001）と、
    どのストーミングにもない付箋についてのナレッジ（K002、警告）を報告します。
  - **Live View で**（`docs/live-view.md`）: ナレッジのある付箋に点、食い違いには印。付箋の詳細にそのナレッジを
    新しい順か種類の順で並べ、1 件を開くと引用・ほかの付箋・版・画像が出ます。ナレッジタブで検索と絞り込み。
    直す・画像を付ける・消す。食い違いは左右に並べ、ホットスポットにする と 食い違いではない を選べます。
  - **消す**: 消したナレッジはすぐに全員から見えなくなり、10 秒間 元に戻す が出ます。その後ストアの掃除が版と画像を
    すべて消し、出典のメッセージをプロジェクトの消去ログに載せます。プロジェクトの各 dt はそのログを追って、自分の
    セッションのデータベースからそのメッセージを消します。`files` では git の履歴に残ります。
  - **`dt mcp`**（`dt guide mcp`）: Claude Code 向けの stdio の MCP サーバーで、読み取り専用です:
    `knowledge_for_element`（付箋か、それを `ref` する付箋を通じた `.dt` の要素）、`knowledge_search`、
    `knowledge_get`。
  - **`dt publish`**（`dt guide publish`）: 各ストーミングの公開用の形（付箋・つながり・配置と、図のコミットと日付）を
    `cloudflare` の Worker に送ります。`main` が変わったときに CI で実行し、送り先は `DOMAINTRAIL_PUBLISH_URL` と
    `DOMAINTRAIL_PUBLISH_PROJECT` で固定します。`--prune` はワークスペースにもうないストーミングを消し、`--out` は
    ファイルに書き出します。Worker は同じ Access の後ろで **読み取り専用のページ** を配信します: 公開された
    ストーミングのキャンバスとナレッジ、ナレッジの一覧、図にない付箋についてのナレッジ、セッションと同じ直す・消す。
- **人が付箋をその場で直す**（ADR 0033、`docs/live-view.md`）: AI の実行なしで。選んだ付箋への操作をひとつにまとめ、
  ツールバー、「…」/ 右クリックのメニュー、キー（Enter、F2、Esc、⌘⇧C）、⌘K のパレットから同じものを使えます —
  チャットに追加、編集、ナレッジを見る、ドメインモデルで見る、このタイムラインで見る、ホットスポットを付ける、
  解決を書く / 解決を直す、リンクをコピー（`#select=` のリンク）。編集 は付箋のラベルと名前（すべての関係を含め、
  それを指す箇所も書き換える）か、ホットスポットの問いを変えます。解決を書く はホットスポットの解決を書きます（空に
  すると再び開きます）。新しいホットスポットはすぐに書かれ、軽いモデルが裏で名前を付けます。dt は `.dtes` の該当する
  トークンだけを書き換えます。参加者は誰でも直せます。直したものは人の版として AI の作業 とチャットに並び、戻すことが
  でき、キャンバスに印が付きます。実行中に直したものを実行が落としたときは直しを当て直し、実行が同じ文言を別に
  書き換えたときは AI の文言のまま か 人の文言にする を選びます。AI には人の直しが渡され、その文言を保ちます。
  ドメインモデルで見る と このタイムラインで見る からは、詳細の戻るボタンとブラウザーの戻るで戻れます。
- **実行が変えたところをイベントストーミングのキャンバスに**（`docs/live-view.md`）: ストーミングを変えた実行の後、
  足した付箋と変えた付箋に 新 / 変 の輪（変えたものは前のラベルを取り消し線で）、消した付箋には 削除 の付いた破線の
  影が、次のそうした実行か 印を消す まで残ります。バーが件数を示し、見えていないものへ案内します（ほかに n 件の変更 →）。
  実行の変更（チャットと AI の作業）の 図で見る は、その実行の印を表示します。印は見る人ごとです。
- **`.dtes`**: `readmodel R { from <event> }`（リードモデルに反映されるイベント）、`event E { from <external> }`
  （こちらのコマンドなしに外から来るイベント）、どの付箋にも（イベントだけでなく）付けられるホットスポットの `on`、
  アクターの `by` を持つポリシー（人が手で当てはめるルール）、外部システムを `handledBy` にするコマンド（変更を参照）。
- **`dt migrate dtes`**（`--dry-run`、または対象のファイル）: 0.7.0 の `.dtes` を新しい関係に書き換え、書き換えられ
  なかったものと、`dt check` がまだ報告するエラーを示します（アップグレード手順を参照）。
- **デザインレベルのルール**（`dt guide storming-rules`）。ヒントに直し方を示すエラーです: S023（0.7.0 の `actor` /
  `target`）、S024（発行者・`handledBy`・`emits` のないコマンド）、S025（ポリシーが発行するコマンドの `by`）、S026
  （同じ関係を 2 度書いた）、S027（どの関係にも名前の出ないアクター・外部システム・集約・リードモデル）、S028（コマンドが
  発生させ、かつ外部システムから `from` で来るイベント）。開いたホットスポットが `on` で付いている要素では S024・S027・
  S008 は出ません。`dt check` はそうした要素を一覧し、Live View は決まっていない発行者や処理者を破線の付箋
  「誰が処理する？」で描きます。S029 は何も生み出さないイベントを示します。
- **インフォ**: エラーと警告に並ぶ 3 つ目の重大度（S029）で、終了コードを変えません。`dt check --format json` では
  `info` と `summary.infos`、言語サーバーでは Information です。
- **`dt check` の警告**: どのバリアントもフィールドを持たない `union`（M026: `enum` にする）と、ID 型や集約があるのに
  `String`・`UUID`・ID 型の基の型で書いた `…Id` / `…Ids` という名前のフィールドや引数（M027: ID 型か `references`
  にする）。
- `dt guide` のトピック `dsl-quick` と `dtes-quick`: `.dt` と `.dtes` の構文を 1 画面に収めた、検査済みの例です。AI が
  それらのファイルを扱うときにも渡されます。
- `dt guide` のトピック `knowledge`（`mcp` と `publish` を含む）。

### 変更

- **`.dtes` の関係はイベントストーミングの文法に従います**（ADR 0032。アップグレード手順を参照）: コマンドはその行の
  すべてを持ちます。`by`（発行する者: アクターか外部システム）、`reads`（発行者が見るリードモデル）、`handledBy`
  （受けて処理し、イベントを生み出す者: 集約か外部システムで、ちょうどひとつ）、`emits` です。`actor` は `by` に、
  `target` は `handledBy` になりました。`by`・`handledBy`・`from` はキーワードになり、ID には使えません。構文エラーは
  意図したキーワードを示します（`handledby` → `handledBy`）。S003 と S006 は意図した関係をヒントに示します（集約を
  `by` → `handledBy`、イベントを `reads` → それから `from` で作るリードモデル、など）。
- **`dt fmt` が本体の句を並べ替えます**（`ref`、`by`、`reads`、`handledBy`、`emits`、`on`、`issues`、`from`、
  `status`、`resolution`、`level` の順に、それぞれのコメントとともに）。いくつもの句に書いた同じ関係は、どれかに
  コメントがない限りひとつのリストにまとめます（`emits A` + `emits B` → `emits A, B`）。
- **デザインレベルを文法のとおりに描きます**（`docs/live-view.md`）。どちらのレイアウトでも、リードモデル → 発行者 →
  コマンド → 処理者 → イベント → ポリシー → コマンドの順で、アクターはコマンドの傍らに置き、同じ要素が処理して同じ
  イベントに至るコマンドには処理者の付箋をひとつだけ描きます。線は 3 種類の見た目 — 流れ（実線の矢印）、時間（破線の
  矢印）、問い（ホットスポットの線、矢じりなし）— です。デザインレベルの時間の順は配置で示し、線を引くのは例外の
  分かれ目と `then` だけです。
- **イベントストーミングのキャンバスの選択と線**（`docs/live-view.md`）: 付箋を選んでも、ほかを暗くしなく
  なりました。同じ付箋のコピーには「k/n」の番号が付き、画面の外のコピーは画面の端の矢印で指します（押すとそこへ
  移ります）。詳細の「同じ付箋 n 件 ‹ k/n ›」でコピーを順に移れます。線にマウスを乗せるか押すと、両端の付箋（種類の
  色と名前。押すとそこへ移ります）と、関係の意味を平易な言葉で示します。これまでの線の説明（ツールチップ）はこれに
  置き換わりました。未解決のホットスポットの「未決定」の枠から、そのコマンドへ問いの線を引きます。
- **AI** が DSL の慣用に従います（決まった値の集合は `enum`、ほかの集約はその ID 型で指す、集約とエンティティはそれぞれ
  自分の ID 型を持つ）。誰も示していない `.dtes` の関係は推測せず、その要素へのホットスポットで尋ねます。
- **Live View の左の列**（`docs/live-view.md`）: ツリーの下に詳細を置き、間に仕切りがあります。ツリーは読む人が
  畳みます（見出し行の ▾、仕切りを上端までドラッグ、仕切りで ↑ / ↓）。畳んでいる間は選んでいるものを見出し行に
  示します。自動では畳まず、ほかの寸法と同じく覚えます。問題 と 差分 には詳細を出しません。詳細は閉じなくなりました
  （閉じるボタンとレールはなくなりました）。列はウィンドウの半分まで広げられます（これまでは 560px まで）。
- 実行カードの AI の文章（回答、要約、選択肢なしの質問）を、回答役のメッセージと同じく Markdown で表示します。
- 見えていないところの更新を知らせるチャットの表示（「…」が更新されました、AI が回答しました）に、移動せずに閉じる ×
  を付けました。

### 削除

- `.dtes` の本体の関係 `actor` と `target`: エラー（S023）になり、`dt migrate dtes` が書き換えます。

### 修正

- 詳細の戻るボタンが、ラベルを表示しているときはストーミングの要素をラベルで示します（ID を示していました）。

### アップグレード手順

コマンドのある 0.7.0 の `.dtes` は検査を通らなくなります: 書き換えてから、`dt check` が尋ねることを決めます。
各段階をレビューできる差分にするため、先にコミットしておきます。

1. **関係を書き換えます:**

   ```sh
   dt migrate dtes --dry-run   # 書き換えるものと残るものを示す
   dt migrate dtes             # その場で書き換える。書き換えられないものがあれば 1 で終わる
   ```

   各コマンドでキーワードだけを変え、コメントと配置は保ちます:

   ```dtes
   // before (0.7.0)
   command ConfirmOrder "注文を確定する" {
     actor Customer
     target Order
     emits OrderConfirmed
   }
   // after (0.8.0)
   command ConfirmOrder "注文を確定する" {
     by Customer
     handledBy Order
     emits OrderConfirmed
   }
   ```

   書き換えられなかったと示されるもの: コマンド以外の要素の `actor` / `target`（それが属するコマンドに移すか、
   消す）と、読めないファイル。後者はたいてい `by`・`handledBy`・`from` という名前の要素があるためです（それと参照を
   改名して、もう一度実行する）。
2. **`dt check` を実行し、残ったものを決めます。** これは書き換えではなく設計の判断です。わかっていることを書き、
   **誰も決めていないことは推測しません** — エラーを消すためにアクター・集約・イベントを作り出さず、その要素に開いた
   ホットスポットを付けて尋ねます。
   - S024。`handledBy` のない（書き換えの後に最も多い）、発行者のない、`emits` のないコマンド:

     ```dtes
     // before: S024
     command ConfirmOrder {
       by Customer
       emits OrderConfirmed
     }
     // after: 処理者がわかっているとき
     command ConfirmOrder {
       by Customer
       handledBy Order
       emits OrderConfirmed
     }
     // after: わからないとき（エラーのヒントが示すホットスポット）。開いている間 S024 は出ない
     hotspot ConfirmOrderOpen "誰が処理する？" {
       on ConfirmOrder
     }
     ```

     ポリシーが `issues` するコマンドに `by` は要りません。
   - S025: ポリシーが発行するコマンドから `by` を消します。手でも発行する人がいれば、その人を `by` にした別の
     コマンドにします（またはポリシーをその人の `by` にします）。
   - S026: 繰り返した関係を消します。S027: その要素が関わる関係に名前を書くか、消すか、ホットスポットを付けます。
     S028: 外部システムから `from` で来るイベントを、コマンドでも発生させません（そのコマンドを外部システムの
     `handledBy` にするか、イベントを 2 つにする）。
   - S003 / S006: ヒントに従います（集約を `by` → `handledBy`、イベントを `reads` → `readmodel { from … }`）。
   - S029 はインフォで、直す必要はありません。残るのが警告とインフォだけなら `dt check` は 0 で終わります。
3. **`dt fmt` を一度実行し**、別にコミットします: 句を並べ替え、繰り返した関係をまとめます。
4. **`dt check --format json` を読むもの**は、重大度 `info` と `summary.infos` を受け付けるようにします。
5. **`.dt` のモデル**に警告 M026 と M027 が出ることがあります:

   ```dt
   // before: M026, M027
   union Status { Draft {} Sent {} }
   customerId: String
   // after（警告のヒントのとおり）
   enum Status { Draft Sent }
   references customer: CustomerId -> Customer
   ```

6. `dt generate ts` で**生成し直します**: 生成された契約テストは、マイナーバージョンの違う domaintrail では読み込みに
   失敗します。
7. **設定**: 変えるものはありません。`knowledge` と `agent.extract` のセクションが新しくできました。ナレッジの抽出は
   `knowledge.extraction.enabled` を設定するまで（またはファシリテーターがセッションで 💡 で有効にするまで）オフです。

## [0.7.0] - 2026-11-04

### 追加

- **イベントストーミング**（`.dtes`、`dt guide storming`、ADR 0024）: `.dt` のモデルの隣に、ストーミングをテキストで
  書けます — イベント、コマンド、ポリシー、アクター、外部システム、集約、リードモデル、ホットスポット、タイムライン、
  グループと、モデルのイベント・集約・コマンドへの `ref`。`level design` でイベントをビッグピクチャーから外し、
  `stage … after …`・`exception`・`then` でストーミングを時間順に並べます（ステージを左から右へ、本流を一直線に、
  例外をその下に）。S001–S022 がストーミングとその `ref` を検査します（`dt guide storming-rules`）。`dt check`・`dt fmt`・
  `dt lsp`（診断、整形、ホバー、アウトライン、定義へ移動）が `.dtes` を扱い、既定の `sources` はこれも見つけます。
  `dt generate ts` が読むのは `.dt` だけです。
- **モード: チャットと AI のある Live View**（`dt guide session`、ADR 0030。AI は Claude Code）:
  - `dt open` — 自分ひとりの Live View。一度だけ使えるリンクでサインインします（`dt open link` で別のリンク）。
    メッセージはすべて AI に届きます。`dt open --host <address>` はチャットのない読み取り専用の Live View を配信します。
  - `dt collab` — コラボのセッション。複数人が同じ Live View を見て、モデルやストーミングの要素についてチャットで話し
    （`#` で要素、`@` で人を指す）、返信・投票・リアクションができます。何を変えるかはファシリテーターが決めます。
    本人確認は `dev`（ループバックで名前を入力）、`access`（Cloudflare Access）、`link` のいずれかです。
    `dt collab --tunnel` は Cloudflare のクイックトンネルを立て、参加者は招待リンク（`dt collab invite`）から申し込み、
    ファシリテーターがひとりずつ入室を許可します。
  - `dt agent` — 動いているセッションの AI を、別の端末やマシンで動かします（`dt collab agent-link` で組にします）。
    `claude` が使えれば `dt open` と `dt collab` は同じプロセスで AI を起動します。
  - AI 宛てのメッセージは仕分けされます: 質問には読み取り専用の回答、依頼は `.dt` / `.dtes` を書き換える実行か、
    ファシリテーターが承認する変更案になります。AI にはそれまでのセッションと、各メッセージを送ったときのビューが
    渡されます。
  - 実行のたびにワークスペースのリビジョンが残ります。ファシリテーターは、作業のカードからその作業だけを打ち消す
    （後の変更は残す）か、コラボのメニューから以前の状態に復元できます。
  - **AI の作業** タブ: 答え待ち・実行中・待ち・終わったもの、実行中の作業がいま何をしているか、作業ごとの変更を
    モデルの言葉で示します。
  - 設定のセクション `open`、`collab`、`agent`、`classifier`（仕分けに使う任意の Cloudflare の分類器）、`templates`
    （`dt guide session-config`）。
- **チャットの `/` コマンド**: `/es:start` と `/model:start` はインタビューを始めます。AI が一問ずつ尋ね、選択肢から
  選べます（単一選択は押すとすぐ送信、複数選択はチェックして送信、「その他」は常にあり。選択肢は全員に見え、答えるのは
  始めた人）。最後にブリーフをまとめ、ファシリテーターが確定します。表示中のストーミングについて、`/es:exceptions`・
  `/es:gaps`・`/es:levels`・`/es:names` が候補（例外、抜けているイベント、レベルを移すイベント、名前を変えるラベル）を
  挙げ、チェックしたものをひとつの実行で反映します。`/es:recap` はセッションをまとめます。`/guide` はブリーフから
  ゴールまでの地図、ファイルからすぐ分かること、AI の助言とその操作を示し、勧めたコマンドには `/` の一覧で星が付きます。
  テンプレート（組み込みとチームのもの）はメッセージの書き出しをコンポーザーに入れます。コマンドは誰でも実行でき、
  ファイルを変えるものはファシリテーターが承認します。
- **ジャーニーファイル**（`domaintrail.journey.json`、`dt guide journey`、スキーマは `schema/journey.schema.json`）:
  ワークスペースでの作業が何のためで、どこまで進んだか — ストーミングごとにひとつのイベントストーミングのジャーニーと、
  名前付きのモデリングのジャーニー（パターン `Whole`、`FromStorming`、`OneContext`、`Review`）を、ブリーフ・ゴール・
  印とともに持ちます。git で管理し、書くのは dt だけです。J001（スキーマどおりに読めること、エラー）、J002・J003
  （ジャーニーが存在しないストーミングやコンテキストを指している、警告）。
  - セッションには現在のジャーニーがひとつあります。アプリバーのチップからジャーニーパネル（ブリーフ、地図、ゴール、
    完了、しまう、ほかのジャーニー）を開きます。参加者の変更はファシリテーターが承認する依頼になります。
  - チャットは人の操作を小さな行で記録します（ゴール、印、ジャーニーの切り替え、依頼とその判断）。ブリーフの確定や
    ジャーニーの完了では、次の一歩とそのボタンを添えたメモが投稿されます。
  - AI の回答・コマンド・実行には現在のジャーニーが渡され、実行はその範囲とレベルの中で行い、越えるときは先に
    尋ねます。
- **Live View の新しいレイアウト**（`docs/live-view.md`）: アプリバー（ドメインモデル / イベントストーミングの
  ワールド切り替え。それぞれ最後のビューを覚える）、現在のジャーニー、問題。左の列はナビゲーターの下に詳細
  （インスペクター）を置き、間をスプリッターで分けます。チャットは右の列。キャンバスの上には、どのビューにも同じ
  ビューバー（ビュー切り替え、対象、レベル、絞り込み、書き出し）。イベントストーミングのワールドには専用の
  ナビゲーター（ストーミング、ステージ、タイムライン）と、ストーミングの要素の詳細があります。文字の大きさの設定
  （4 段階）。空のビューは、そのワールドの始め方を示します。
- **印刷と書き出し**（`docs/live-view.md`）: 印刷では表示中の図だけを 1 ページに収め、見出しの行を付けます。
  ビューバーの書き出しメニューから、印刷と、PNG・ポータブルな SVG（ブラウザ・Figma・Inkscape で開ける、素の図形と
  テキスト）・PDF の保存ができ、見出しと凡例を含めることもできます。「詰めて表示」でどの図も詰めて配置します。
- **`dt export`**（`dt guide export`）: `dt export svg` は Live View の図を、ブラウザなしで同じ SVG に描きます（毎回同じ
  出力。CI で作るドキュメント向け）。`dt export sources` は `.dt`・`.dtes` と設定ファイルをひとつの ZIP にまとめます。
  Live View のメニュー（ソース一式をダウンロード）からも同じものを保存できます。
- **`dt session prune`**: もう存在しないワークスペース（`--older-than <days>` で、使われていないもの）の状態を一覧し、
  `--yes` で削除します。
- **`domaintrail.local.jsonc`**: 設定にマージされる、git で無視するローカルの上書き。AI がワークスペースの外で読む
  パス（`agent.read.paths`）はここからだけ受け付けます。セキュリティに関わる設定が変わると、起動時に承認を求めます
  （`~/.config/domaintrail/trust.json` に記録。端末がなければ `--yes`）。
- **DSL**: 宣言のキーワードをフィールド・引数・用語・コマンド・判別子の名前に、どのキーワードも列挙値や union の
  バリアントの名前に使えます。値オブジェクトと union は、有限の値を持つなら再帰できます（M012）。値オブジェクトも
  フィールドセット（`with`）を取れます。
- **生成される TypeScript**（ADR 0028）: 集約自身の不変条件を一度だけ検査する `check<Aggregate>Common`。契約テストが
  再帰する型の値を作ります（`generate.ts.tests.maxRecursionDepth`、既定 4、型ごとにも指定可）。
  `generate.ts.contexts.<Ctx>.module` で、別のパッケージに生成したコンテキスト同士が import し合えます。
- `dt guide` のトピック: `storming`、`storming-refs`、`storming-views`、`storming-rules`、`storming-practice`、
  `modeling-practice`、`journey`、`export`、`session`（と `session-config`、`session-revisions`、`session-agent`）。
  AI にはこの進め方が渡され、AI は `dt guide` を実行できます。

### 変更

- **生成される TypeScript**（ADR 0028。アップグレード手順を参照）:
  - コマンドは引数を集約の後のひとつのオブジェクトで受け取ります。型は `<Command><Aggregate>Params`
    （`cancel(order, { reason })`）。決定（decision）、要求の検査、契約テストの入力も同じです。
  - `UUID` を基にする ID とドメインプリミティブは形式（RFC 9562）を検査します。`make<Name>` は不変条件 `uuid` 付きの
    `Result<Name, Invalid<Name>>` を返し、その型に独自の不変条件 `uuid` は付けられません（M002）。
  - 式のない集約の不変条件のスロットは `<Aggregate>Common` を受け取ります。
  - 契約テストは支援コードをパッケージのサブパス `domaintrail/testing` から import し、読み込み時に生成した
    domaintrail と合っているかを確かめます。fast-check は任意の peer dependency です。
  - 生成される検査はモデルのように読めます（`A implies B` の違反は `A && !B`、ラムダの名前は `.dt` のまま、文字列は
    `'…'`）。`references` の参照先は `@see {@link …}` になります。
- **M025**（エラー）: コンテキストの説明（`///`）は、そのファイル全体でひとつだけ書けます。これまでは 2 つ目以降が
  ファイル名しだいで黙って捨てられていましたが、今は残した方の場所とともに報告されます。
- **dt のファイルはワークスペースの外に置きます**（`dt guide config`）: セッション、サーバーのアドレス、
  `dt generate ts` の記録は `~/.local/state/domaintrail/<workspace>/`（`$XDG_STATE_HOME`、または
  `DOMAINTRAIL_STATE_DIR`）に、レイアウトは `~/.cache/domaintrail/<workspace>/`（`$XDG_CACHE_HOME`）に置きます。
  Windows では `%LOCALAPPDATA%` の下です。それを使う最初のコマンドが、既存の `.domaintrail/` をそこへ移します。
- Live View のペイロードと `dt show --format json` のモデルの形が変わりました: `{ contexts, elements }` は宣言順の
  リスト、要素は `kind` によるバリアント、列挙値は `{ name, label }`、二項演算子は名前（`eq`、`and` など）です。
  生成される TypeScript はこれでは変わりません。
- Node.js 22.13 以上が必要です（これまでは 22.12）。
- Live View の図を tldraw ではなく React Flow で描くようにし、どの https のオリジンでも図が消えなくなりました。
  ドラッグは常にパン（手のツール `H` はなくなりました）、Shift + ドラッグで範囲選択、tldraw のほかのショートカットは
  なくなりました。`+`、`-`、`Shift+0/1/2` はそのままです。
- Live View に DomainTrail のロゴと、両テーマで一貫した配色を入れました: イベントストーミングの付箋は慣例の色、
  モデルの種類は色相・形・ステレオタイプで示し、選択・差分・診断はノードの色を変えない重ね表示です。
- 凡例の表示はキャンバスごとに切り替え、既定では隠します。
- 名前の表示の既定はラベルです。ラベルがない、または空のときは名前を表示します。

### 削除

- `dt view`: `dt open` を使ってください（`--port`、`--host`、`--base` はそのまま）。実行すると、代わりのコマンドを
  示して失敗します。
- `domaintrail.jsonc` の `view` セクション: `open` になりました。`view` のある設定は、各キーの移り先を示して読み込みを
  拒否します。
- 生成される契約テストの `tests/_testing.ts`（`domaintrail/testing` に置き換え）。以前に書かれたものは
  `dt generate ts` が削除します。

### 修正

- Live View を再読み込みすると、直前のワールド・ストーミング・ビューに戻り、最初のフレームからレイアウトが落ち着いた
  位置に描かれます（列、アプリバー、ビューバーが後から動かなくなりました）。
- 言語サーバーが `dt check` と同じ順（コードポイント順）でソースを読みます。
- Live View のソース表示で、`.` の後のキーワードを名前として色付けします。
- 生成は、書き込むどのディレクトリでもシンボリックリンクを拒否します。
- 内部: コードをコンテキスト、ケイパビリティ、プラットフォーム、共有カーネル、アプリに分け、その境界をテストで
  検査しています（ADR 0025、ADR 0027）。コントリビューターは `CONTRIBUTING.md` を参照してください。

### アップグレード手順

必要なら先に Node.js を更新し（22.13 以上）、次に設定、モデル、生成の順に進め、最後にコードを直します。

1. **`dt view` → `dt open`。** スクリプトやドキュメントで置き換えます。オプションは同じです:

   ```sh
   dt view --port 8080 --base main   # before (0.6.0)
   dt open --port 8080 --base main   # after (0.7.0)
   ```

   `domaintrail.jsonc` の `view` セクションを `open` に改名します（改名するまで dt は古いものを拒否します）:

   ```jsonc
   "view": { "port": 8080 }   // before
   "open": { "port": 8080 }   // after
   ```

   設定で `sources` を指定していて、ストーミングを足すなら、`.dtes` のグロブ（`"**/*.dtes"`）も書きます。既定は両方を
   見つけます。
2. **`.domaintrail/` はワークスペースの外へ移ります。** `dt open` か `dt generate ts` を一度実行すると、
   `Moved .domaintrail/ to ~/.local/state/domaintrail/<workspace>/` と表示し、空になったディレクトリを削除します。
   先に旧バージョンの `dt view` を止めてください。`dt generate ts` の記録は移りません: 次の実行の後、それが
   もう書かない以前の生成ファイル（移した出力ディレクトリ、削除したコンテキスト）は手で削除します。その後
   `.gitignore` の `.domaintrail` の行は消して構いません。CI やコンテナでホームディレクトリに書けないときは、
   `DOMAINTRAIL_STATE_DIR` に書き込めるディレクトリを指定します。
3. **M025。** 複数のファイルに分けたコンテキストで、`context X` の上の `///` が複数のファイルにあれば、ひとつに
   まとめ（コンテキスト全体の型とともに `context.dt` に置く）、ほかは削除します:

   ```dt
   // before: sales/order.dt と sales/customer.dt の両方に
   /// Orders and customers.
   context Sales { ... }
   // after: /// は sales/context.dt だけに置き、ほかのファイルは /// なしで `context Sales { ... }` と書く
   ```

   `dt check` が 0 で終わるまで直します（M011 は、`<Command><Aggregate>Params` のような新しい生成名とぶつかる要素も
   報告します）。
4. `dt generate ts` で**生成し直し**、型検査をしてコードを直します:
   - **コマンドの引数はひとつのオブジェクトです。** 呼び出し側も実装側も、引数を名前で書きます:

     ```ts
     // before (0.6.0)
     orderCommands.cancel(order, reason);
     orderCommands.place(id, customer);
     cancel: decide<Sales.CancelOrderDecision>(Sales.OrderShape, { Draft: (order, reason) => … }),
     // after (0.7.0)
     orderCommands.cancel(order, { reason });
     orderCommands.place({ id, customer });
     cancel: decide<Sales.CancelOrderDecision>(Sales.OrderShape, { Draft: (order, { reason }) => … }),
     ```

     手で書いた要求の検査や、契約テストに渡す例（`[order, { reason }]`）も同じです。
   - **`UUID` を基にする ID とプリミティブは `Result` を返します。** これを扱います。作り方から UUID であることが
     確かな値は取り出してよく、失敗はバグです。フィクスチャやテストでは UUID を使います:

     ```ts
     // before (0.6.0)
     const id = Sales.makeOrderId(crypto.randomUUID());
     // after (0.7.0)
     const made = Sales.makeOrderId(crypto.randomUUID());
     if (!made.ok) throw new Error(`not a UUID: ${made.error.value}`);
     const id = made.value;
     ```

     そのような型に独自の不変条件 `uuid` があれば改名します（M002）。
   - **式のない集約の不変条件**: その実装（`…DeclaredChecks` のスロット）の型を、状態の型ではなく
     `<Aggregate>Common` にします。
   - **契約テスト**: `cases`、`suite`、`Suite`、`TestCase` は `domaintrail/testing` から import します（生成された
     `tests/_testing.ts` や `tests/index.ts` からではなく）。`domaintrail` と `fast-check` は dev dependency のままに
     します。今後 domaintrail を更新したら毎回 `dt generate ts` を実行し直してください: 生成されたテストは、マイナー
     バージョンの違う domaintrail では読み込みに失敗します。
5. **モデルの JSON を読むもの**（`dt show --format json` や Live View のペイロード）は新しい形に合わせます:
   `contexts` と `elements` はリストです（要素はキーではなく `name` と `context` で探す）。要素は `kind` で見分け、
   列挙値は `{ name, label }` です。

## [0.6.0] - 2026-10-28

### 追加

- **Live View を git のリビジョンと比較**（`docs/live-view.md`）: ヘッダーの 比較対象 メニュー、または変更ペインの見出しから、
  追加・変更・削除を何と比べて表示するかを選べます — 前回の保存（既定）か、git のリビジョン（ブランチ、タグ、最近のコミット、
  または入力した任意のリビジョン）です。`dt view --base <ref>` で最初から指定して起動できます。図はノードのフィールドに、
  インスペクターは 構造・状態遷移・振る舞い タブの行に印を付けます（追加、変更、削除は取り消し線、変更されたものは変更前の値も
  表示）。
- **Getting started** を英語と日本語で追加しました（`docs/getting-started.md`、`docs/getting-started.ja.md`）。README は
  それを中心に再構成しました。
- 変更履歴をパッケージに含めました（`node_modules/domaintrail/CHANGELOG.md`、`CHANGELOG.ja.md`）。`dt guide` は、更新後に
  そのアップグレード手順に従うようエージェントに伝えます。

## [0.5.0] - 2026-10-24

### 追加

- **ポリシー**（`dt guide reactions`、ADR 0022）: `policy P when Event -> Aggregate.command` — イベントが起きたら、
  ポリシーを宣言したコンテキスト自身のコマンドがいずれ実行される、という反応を書けます。M023 がイベント・集約・コマンドを
  検査し、同じ反応の重複を警告します。ポリシーごとに、イベントからコマンドの入力（`<Command><Aggregate>Input`）を作る
  ハンドラの型が生成されます。`generate.ts.policies: "required"`（既定は `"optional"`、`generate.ts.contexts` で
  コンテキストごとにも指定可）にすると `<Context>PolicyHandlers` が生成され、契約テストがそれを受け取り、どのイベントも
  コマンドが受け付ける入力になることを検査します。コンテキストマップはポリシーをイベントによる依存として数えます。
- **検証済み型**（`dt guide verified`、ADR 0023）: `verified X of T for C? errors E` — 集約の外で行った検査（他の誰も
  使っていないメールアドレスなど）の証拠です。作れるのは利用者が書く非同期ファクトリ `Make<Name>` だけで、コマンドは
  それを引数として受け取ります。M024 は検証済み型をコマンドの引数に限ります。
- **ペイロードの名前**（ADR 0021）: イベントやエラーのフィールドが、名前の違う値（引数、そのフィールド、コマンド前後の
  集約のフィールド）から値を取っていそうなときに M022 が警告します。
- **Zed 拡張**（`editors/zed`）と **tree-sitter 文法**（`tree-sitter-domaintrail`）: Zed でのハイライト、アウトライン、
  `dt lsp`。tree-sitter を使う他のエディタ向けの文法（`dt guide editors`）。
- **キャストを防ぐ lint**（`dt guide lint`）: どのドメイン型も `as` を使わずに作る方法と、oxlint または
  typescript-eslint で `no-unsafe-type-assertion` を有効にする方法。oxlint / ESLint の設定がこのルールに触れていないとき、
  `dt generate ts` がヒントを表示します（`--format json` では `hints`）。`"lintHint": false` で止められます。ID、
  ドメインプリミティブ、検証済み型の JSDoc に、それぞれの作り方を書きました。
- 生成されるランタイムに `parseDecimal(text)`: `Decimal` を作る唯一の場所です。
- `dt guide policies`: 変わりうる方針（ポリシー）に依存するルールの書き方。
- `examples/shop` を完全なプロジェクトにしました: すべての集約の実装、アプリケーション層（ユースケース、リポジトリ、
  イベントストア、ポリシー、検証済み型のファクトリ）、テスト、デモ。README で説明しています。
- 言語サーバー: コマンドの名前を変更（リネーム）できます。

### 変更

- ワークスペースのファイルを集めるすべてのコマンド（`check`、`generate`、`view`、`fmt`、`show`、`lsp`）は、
  `.gitignore`（ルート、そのサブディレクトリ、リポジトリの最上位までの親ディレクトリのもの）と `.git/info/exclude` が
  無視するファイルを読み飛ばします。`"respectGitignore": false` で無効にできます。コマンドラインで指定したファイルは
  読み飛ばしません。
- 言語サーバーが設定ファイルを見つけられないとき、設定を持つディレクトリの下で最初に開いた `.dt` ファイルによって、
  その設定がワークスペースになります。

### 修正

- `Int` や `Decimal` を基にするドメインプリミティブを、`count()` や `length()` が計算する数と比較できるようにしました。

### アップグレード手順

1. モデルの `.dt` ファイルが `.gitignore` で無視されるディレクトリにあると、ワークスペースに含まれなくなります。
   ファイルを移すか、`domaintrail.jsonc` に `"respectGitignore": false` を書いてください。`dt check` を実行し、
   ファイル数が以前と同じか確かめます。
2. M011: `parseDecimal` はランタイムの名前になりました。その名前の要素がモデルにあれば名前を変えてください。
3. `dt generate ts` を実行します。lint のヒントが出たら `dt guide lint` に従い（または `"lintHint": false`）、
   コード中のドメイン型へのキャストを `make<Name>` / `parseDecimal` に置き換えます。
4. 新しい警告が出ることがあります: M022（イベントやエラーのフィールドを値の出どころに合わせて名前を変えるか、
   出どころの名前をフィールドに合わせる）。警告では `dt check` は失敗しません。

## [0.4.0] - 2026-10-24

### 追加

- コマンドの **`requires`**（`dt guide requires`、ADR 0017）: `requires name { expr } else Error` — 式が成り立つときだけ
  コマンドを受け付け、成り立たなければそのエラーを返します（M019）。
- コマンドの **`changes`**（`dt guide changes`、ADR 0019）: コマンドが変更してよいフィールド（M021）。
- **多重度と `when` を持つ `emits`**（`dt guide events`、ADR 0018）: `X?`、`X[0..*]`、`X[1..*]`、`X[n..m]`、
  一部の結果でだけ発生するイベントには `X when Draft ->` / `X when -> Completed`。
- 式の **`unique` と `contains`**、および式を持たず言葉だけで書く不変条件（M018、ADR 0016）。
- **決定（decision）と `decide`**（`dt guide decide`）: 各コマンドは `<Command><Aggregate>Decision` として実装します —
  遷移元の状態ごとに、結果の `set` と `events` を返し、ランタイムの `decide(<Aggregate>Shape, decision)` が集約を
  作ります。足りないイベント、余分なイベント、変更してはいけないフィールドを、コンパイラが名前を挙げて報告します。
- **生成される検査とコンストラクタ**（ADR 0020）: 不変条件と要件の式から `check<Name>` /
  `check<Command><Aggregate>Requires`、すべての ID とドメインプリミティブに `make<Name>`。
- **生成される契約テスト**（`dt guide tests`）: `generate.ts.tests`（`runner`: `bun`、`vitest`、`jest`、`node`。
  `out`）を指定すると、`dt generate ts` がコンテキストごとに fast-check のスイートを書き出し、コンストラクタ、要件、
  各コマンド後の不変条件、イベント、純粋性を検査します。プロジェクトに `fast-check` が必要です。
- **`dt fmt`**: `.dt` ファイルを、コメントを保ったまま一つの正規のレイアウトに整形します（CI 向けに `--check`）。
  LSP の整形にも使われます。
- **`dt show <name>`**: 要素・状態・コマンド・コンテキストを一つ、解決した形で、使っている側とともに表示します
  （`--format json`）。
- **`dt lsp`**: `dt check` の診断、定義へ移動、参照、ホバー、アウトライン、補完、リネームを提供する言語サーバー。
- 診断の**ヒント**（「もしかして …」や、何を変えればよいか）と、`check` と `generate ts` の `--format json`
  （スキーマは `schema/diagnostics.schema.json`）。
- 生成されるすべての宣言に、DSL の位置を指す `@see <file>:<line>`。
- どのコマンドも扱うコード向けのランタイムヘルパー `outcome(value)`（`{ to, aggregate, events }`）と
  `eventList(events)`。
- M020（警告）: 集約の ID 型の引数を持たない `create command`。

### 変更

- **`emits X` は、コマンドが成功したときにちょうど 1 つの `X`** を意味します（以前は「発生させうる」）。エラーのときは
  何も発生させません。
- **コマンドの結果は結果（遷移先）ごとのキーを持つ形**になりました: タプル `[aggregate, events[]]` の代わりに
  `{ Confirmed: { aggregate, events: { OrderConfirmed } } }`。イベントは名前をキーとし、順序を持ちません。イベントの
  ないコマンドは `NoEvents` です。
- コマンドは純粋関数です: ID と時刻は引数として受け取ります（ファクトリは自分の ID を受け取ります）。
- `ok` は契約からだけ型を推論するので、リテラル中の余分なイベントが報告されます。
- `changes` のないコマンドは、共通フィールドを変更しません。
- 生成されるモジュールが値（`<Aggregate>Shape`）をエクスポートします: `import type` ではなく値として import します。
- `dt guide` はクイックリファレンスとトピック一覧を表示します。`dt guide <topic>` で 1 節、`dt guide <rule>` で 1 ルール、
  `dt guide --all` でガイド全体。
- `[0..1]` は `?` と、`[1..1]` は多重度なしと同じ意味になりました。
- Live View は各イベントの多重度と `when`、`requires` と `changes`、問題ペインのヒントを表示します。

### 削除

- `byState` と `<Command><Aggregate>ByState` 型（0.3.0）: すべてのコマンドを `decide` で実装します。

### アップグレード手順

まずモデルを変え、次に生成し、最後にコードを直します。規則の詳細は `dt guide events`、`dt guide changes`、
`dt guide decide` にあります。

1. **イベント。** `emits X` は、成功するたびにちょうど 1 つの `X` になりました。`emits` の各項目について、そのイベントが
   いつ発生するかを決めて、そのとおりに書きます:

   ```dt
   // 変更前（0.3.0）: 「発生させうる」
   command changeNote(note: String?)
     Draft -> Draft, Confirmed -> Confirmed
     emits NoteChanged
   command cancel(reason: CancelReason)
     Draft | Confirmed -> Cancelled
     emits OrderCancelled, RefundRequested
   // 変更後（0.4.0）
   command changeNote(note: String?)
     Draft -> Draft, Confirmed -> Confirmed
     changes note
     emits NoteChanged?                    // 高々 1 つ。いくつでもなら X[0..*]
   command cancel(reason: CancelReason)
     Draft | Confirmed -> Cancelled
     emits OrderCancelled,
           RefundRequested when Confirmed -> // Confirmed からのときだけ
   ```

2. **ファクトリは ID を、コマンドは時刻を受け取ります。** 各 `create command` に集約の ID 型の引数を加え（加えるまで
   M020 が警告します）、実装が時計を読んでいたところには `Timestamp` の引数を加えます:

   ```dt
   create command place(customer: CustomerId) -> Draft            // 変更前
   create command place(id: OrderId, customer: CustomerId) -> Draft // 変更後
   ```

   ID は呼び出し側が作って（`make<Name>(crypto.randomUUID())`）渡します。
3. **`changes`。** 遷移元と遷移先の状態に共通するフィールド（状態のない集約ではすべてのフィールド）を変更するコマンドに、
   `changes f1, f2` を加えます。書かないと、生成される決定の型がそのフィールドの設定を許しません。
4. **必要なら `requires`。** 何かを変える前にエラーを返す検査は `requires name { expr } else Error` にできます。生成される
   `check<Command><Aggregate>Requires` と契約テストがそれを検査します。
5. **予約された名前（M011）。** `decide`、`Decide`、`Shape`、`NoChanges`、`outcome`、`eventList`、`NoEvents`、
   `Outcome`、`EventOf`、`sameOptional`、`sameList`、`distinct` はランタイムの名前に、`<Command><Aggregate>Decision`、
   `<Aggregate>Shape` は生成される名前になりました: 衝突する要素の名前を変えます。`dt check` が 0 で終わるまで直します。
6. **生成し直し、すべてのコマンドを `decide` で書き直します。** 結果の `set`（`changes` のフィールドと遷移先の状態で
   新しく持つフィールド。ファクトリはすべてのフィールドを設定し、省略可能なものは `undefined`）と `events` を、遷移先の
   状態をキーにして返します（状態のない集約では集約名がキー）。遷移元が一つでも、遷移元の状態ごとにハンドラを書きます。
   ファクトリは一つの関数です:

   ```ts
   // 変更前（0.3.0）
   import { byState, ok, type Sales } from '../generated/domain/index.js';
   export const orderCommands: Sales.OrderCommands = {
       place: (customer) => {
           const order: Sales.DraftOrder = { state: 'Draft', id: crypto.randomUUID() as Sales.OrderId, items: [], customer };
           return ok([order, [{ type: 'OrderPlaced', orderId: order.id }]] as const);
       },
       confirm: (order, at) =>
           ok([{ ...order, state: 'Confirmed', confirmedAt: at }, [{ type: 'OrderConfirmed', orderId: order.id, confirmedAt: at }]] as const),
       changeNote: byState<Sales.ChangeNoteOrderByState>({
           Draft: (order, note) => ok([{ ...order, note }, []] as const),
           Confirmed: (order, note) => ok([{ ...order, note }, []] as const),
       }),
   };

   // 変更後（0.4.0）
   import { Sales, decide, ok } from '../generated/domain/index.js';
   export const orderCommands: Sales.OrderCommands = {
       place: decide<Sales.PlaceOrderDecision>(Sales.OrderShape, (id, customer) =>
           ok({ Draft: { set: { id, items: [], customer, note: undefined }, events: { OrderPlaced: { type: 'OrderPlaced', orderId: id } } } }),
       ),
       confirm: decide<Sales.ConfirmOrderDecision>(Sales.OrderShape, {
           Draft: (order, at) =>
               ok({ Confirmed: { set: { confirmedAt: at }, events: { OrderConfirmed: { type: 'OrderConfirmed', orderId: order.id, confirmedAt: at } } } }),
       }),
       changeNote: decide<Sales.ChangeNoteOrderDecision>(Sales.OrderShape, {
           Draft: (order, note) => ok({ Draft: { set: { note }, events: {} } }), // `emits NoteChanged?` なら、備考が変わったときに渡す
           Confirmed: (order, note) => ok({ Confirmed: { set: { note }, events: {} } }),
       }),
   };
   ```

7. **呼び出し側**はキー付きの結果を読みます: `result.value.Confirmed.aggregate` / `.events.OrderConfirmed`。どのコマンドも
   扱うコードでは `outcome(result.value)` → `{ to, aggregate, events }` と `eventList(events)` を使います。
8. 型検査します（`tsc --noEmit`）。契約と実装が食い違うとき — いつも発生させられるとは限らないイベント、変更が必要な
   フィールド — は、実装ではなく DSL を変えます（`X?`、`changes`）。
9. 必要なら契約テストを有効にし（`generate.ts.tests`、`dt guide tests`）、一度 `dt fmt` を実行します。

## [0.3.0] - 2026-10-19

### 追加

- 遷移元の状態ごとのハンドラ: 遷移先が遷移元の状態によって決まるコマンドには `<Command><Aggregate>ByState` も生成され、
  ランタイムの `byState({...})` で実装します（ADR 0015）。
- 状態遷移図は遷移ごとに辺を描き、インスペクタは遷移ごとに行を表示します。

### 変更

- **コマンドは `from … to …` の代わりに遷移を並べます**（ADR 0014）: `Draft -> Confirmed`、
  `Draft | Confirmed -> Cancelled`、`Draft -> Draft, Confirmed -> Confirmed`。ファクトリは遷移元のない遷移を一つ
  持ちます（`-> Draft`）。一つの状態は、コマンドごとに一つの遷移の遷移元になります（M006）。`from` と `to` は
  キーワードではなくなりました。
- 遷移先が遷移元の状態によって決まるコマンドの生成される契約は、入力の状態についてジェネリックになり、`Draft` からは
  `Draft`、`Confirmed` からは `Confirmed` が返ります。

### 修正

- `npm publish` が警告しないよう、パッケージの `bin` のパスの書き方を直しました。

### アップグレード手順

1. 各コマンドの `from … to …` を遷移に書き換えます:

   ```dt
   // 変更前（0.2.0）
   create command place(customer: CustomerId) to Draft
   command confirm(at: Timestamp) from Draft to Confirmed emits OrderConfirmed
   command changeNote(note: String?) from Draft | Confirmed to Draft | Confirmed
   // 変更後（0.3.0）
   create command place(customer: CustomerId) -> Draft
   command confirm(at: Timestamp) Draft -> Confirmed emits OrderConfirmed
   command changeNote(note: String?) Draft -> Draft, Confirmed -> Confirmed // どの遷移元がどこへ行くかを書く
   ```

   どの遷移元からどの遷移先へも行けるなら、`from A | B to C | D` は `A | B -> C | D` になります。できるだけ正確な
   遷移を書いてください。
2. `dt check`、続いて `dt generate ts` を実行します。遷移先が遷移元の状態によって決まるコマンドは契約がジェネリックに
   なります: 型アサーションの代わりに
   `byState<Ctx.<Command><Aggregate>ByState>({ Draft: (…) => …, Confirmed: (…) => … })` で実装します。

## [0.2.0] - 2026-10-18

### 追加

- **項目セット**（`dt guide field-sets`、ADR 0013）: `fields Name { ... }` で普通のフィールドの集まりを宣言し、集約・
  エンティティ・イベントが `with A, B` でそれを持ちます（M016）。共有コンテキストにも置けます。要素が継承する
  インターフェースが生成されます。
- コンテキストごとに生成される union: `DomainEvent`（すべてのイベント）、`Aggregate`（すべての集約）、
  `<Aggregate>Event`（集約のコマンドが発生させるイベント）。
- M017（警告）: 集約のコマンドが発生させるイベントに、その集約の ID 型のフィールドがない。
- ガイドで、ドメインのフィールドと技術的なフィールドの違いと、技術的なメタデータをエンベロープで付ける方法を説明しました。
- Live View: カタログのフィルタ（テキスト、種類、コンテキスト）。エクスプローラ、カタログ、インスペクタ、構造図での
  項目セットの表示。

### 変更

- Live View: カタログのカードは、バッジを見出しの上に、ラベルを名前の上に置きます。カタログのセクションへのリンクは
  なくなりました（フィルタでセクションを探せます）。

### アップグレード手順

1. M011: `DomainEvent`、`Aggregate`、`<Aggregate>Event` は生成される名前になりました。これらと名前が衝突する
   コンテキストの要素の名前を変え、`dt check` を実行します。
2. `fields` と `with` はキーワードになりましたが、フィールド名や引数名としては引き続き使えます。
3. 新しい M017 の警告には、集約の ID をそのイベントに加えて対応します（`orderId: OrderId`）。

## [0.1.0] - 2026-10-18

最初に公開したバージョンです。

### 追加

- DomainTrail DSL: 境界づけられたコンテキスト、状態を持つ集約、エンティティ、値オブジェクト、ID、ドメインプリミティブ、
  列挙型、union、コマンド（`from … to …`）、イベント（`persistent`）、エラー、共有コンテキスト、ラベルと説明、
  不変条件の式。ルール M001〜M015 と L001〜L003。
- `dt` CLI（`domaintrail` としてもインストールされます。Node.js 22.12 以降）: `dt check`、`dt generate ts`
  （TypeScript の型とコマンドの契約。`generate.ts.contexts` でコンテキストごとの出力先）、`dt view`、`dt guide`。
- `domaintrail.jsonc`（`sources`、`generate.ts`、`view`）と、その JSON Schema `schema/domaintrail.schema.json`。
- Live View（`dt view`）: コンテキストマップ、構造図（3 段階）、カタログ、状態遷移図、ソースを表示するインスペクタ、問題と
  変更の一覧。保存のたびに更新されます。日本語と英語、ライトとダーク。

[Unreleased]: https://github.com/hisamekms/domaintrail/compare/v0.24.0...HEAD
[0.24.0]: https://github.com/hisamekms/domaintrail/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/hisamekms/domaintrail/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/hisamekms/domaintrail/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/hisamekms/domaintrail/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/hisamekms/domaintrail/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/hisamekms/domaintrail/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/hisamekms/domaintrail/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/hisamekms/domaintrail/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/hisamekms/domaintrail/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/hisamekms/domaintrail/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/hisamekms/domaintrail/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/hisamekms/domaintrail/compare/v0.13.1...v0.14.0
[0.13.1]: https://github.com/hisamekms/domaintrail/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/hisamekms/domaintrail/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/hisamekms/domaintrail/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/hisamekms/domaintrail/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/hisamekms/domaintrail/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/hisamekms/domaintrail/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/hisamekms/domaintrail/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/hisamekms/domaintrail/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/hisamekms/domaintrail/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/hisamekms/domaintrail/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/hisamekms/domaintrail/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/hisamekms/domaintrail/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/hisamekms/domaintrail/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/hisamekms/domaintrail/compare/b9f56885cde82f404bbf6b558f43b8ecb6254dfe...v0.2.0
[0.1.0]: https://github.com/hisamekms/domaintrail/tree/b9f56885cde82f404bbf6b558f43b8ecb6254dfe
