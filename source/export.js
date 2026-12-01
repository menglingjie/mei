import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { files, sites, identity } from './index.js';

const SCHEMA_VERSION = `1.0.0`;
const benchmarkIds = Object.keys(files);
const familyById = new Map(Object.entries(files));
const idByFamily = new Map(Object.entries(files).map(([id, family]) => [family, id]));

const compare = (first, second) => first < second ? -1 : first > second ? 1 : 0;
const fail = message => { throw new Error(`Structured data validation failed: ${message}`); };

const metadataOf = metadata => ({
	schemaVersion: SCHEMA_VERSION,
	generatedAt: new Date().toISOString(),
	source: `mei`,
	sourceRevision: null,
	...metadata,
});

// Mei grades are keyed by family name; convert them to stable benchmark file keys.
const gradeEntries = model => {
	const unknown = Object.keys(model.grades).filter(family => !idByFamily.has(family));
	if (unknown.length) throw new Error(`Unknown benchmark family in grades: ${unknown.join(`, `)}`);
	return benchmarkIds
		.filter(id => Object.hasOwn(model.grades, familyById.get(id)))
		.map(id => [id, model.grades[familyById.get(id)]]);
};

export const buildModelRecords = (data, modelResults, metadata) => {
	const known = new Set(data.map(entry => entry.family));
	return {
		...metadataOf(metadata),
		models: modelResults.map(model => {
			for (const family of Object.keys(model.grades))
				if (!known.has(family)) throw new Error(`Unknown benchmark data family: ${family}`);
			const grades = Object.fromEntries(gradeEntries(model));
			return {
				id: model.name,
				name: model.name,
				lab: model.lab,
				rank: model.rank,
				score: model.score,
				cost: model.cost ?? null,
				tokens: model.tokens ?? null,
				benchmarkCount: Object.keys(grades).length,
				grades,
			};
		}),
	};
};

export const buildBenchmarkRecords = (data, modelResults, metadata) => {
	const rawIndex = new Map();
	for (const { family, rows } of data)
		for (const row of rows)
			rawIndex.set(`${family}\0${identity(row)}`, row);
	const results = [];
	for (const model of modelResults)
		for (const [benchmarkId, normalizedScore] of gradeEntries(model)) {
			const family = familyById.get(benchmarkId);
			const row = rawIndex.get(`${family}\0${model.name}`);
			if (!row) throw new Error(`Missing raw benchmark row:\nmodelId=${model.name}\nbenchmarkId=${benchmarkId}`);
			results.push({
				modelId: model.name,
				modelName: model.name,
				lab: model.lab,
				benchmarkId,
				benchmarkName: family,
				sourceUrl: sites[family] ?? null,
				rawScore: row.score ?? null,
				normalizedScore,
				tokens: row.tokens ?? null,
				costUsd: row.usd ?? null,
			});
		}
	results.sort((first, second) => compare(first.modelId, second.modelId) || compare(first.benchmarkId, second.benchmarkId));
	return { ...metadataOf(metadata), results };
};

export const buildBenchmarkMetadata = (data, metadata) => {
	const present = new Set(data.map(entry => entry.family));
	return {
		...metadataOf(metadata),
		benchmarks: benchmarkIds
			.filter(id => present.has(familyById.get(id)))
			.map(id => {
				const family = familyById.get(id);
				return {
					id,
					name: family,
					sourceUrl: sites[family] ?? null,
					family,
					description: null,
					scoreDirection: `higher_is_better`,
				};
			}),
	};
};

const cell = value => {
	if (value === null || value === undefined) return ``;
	if (typeof value === `number` && !Number.isFinite(value)) return ``;
	const text = String(value);
	return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, `""`)}"` : text;
};

const table = lines => `${lines.map(fields => fields.map(cell).join(`,`)).join(`\n`)}\n`;

export const buildModelsCsv = (models, ids) => table([
	[`model_id`, `model_name`, `lab`, `rank`, `score`, `cost`, `tokens`, `benchmark_count`, ...ids.map(id => `grade_${id}`)],
	...models.map(model => [
		model.id, model.name, model.lab, model.rank, model.score, model.cost, model.tokens, model.benchmarkCount,
		...ids.map(id => model.grades[id] ?? null),
	]),
]);

export const buildBenchmarkCsv = results => table([
	[`model_id`, `benchmark_id`, `raw_score`, `normalized_score`, `tokens`, `cost_usd`],
	...results.map(result => [
		result.modelId, result.benchmarkId, result.rawScore, result.normalizedScore, result.tokens, result.costUsd,
	]),
]);

export const parseCsv = text => {
	const records = [];
	let record = [], field = ``, quoted = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (quoted) {
			if (char === `"`) {
				if (text[index + 1] === `"`) { field += `"`; index++; }
				else quoted = false;
			} else field += char;
		} else if (char === `"` && field === ``) quoted = true;
		else if (char === `,`) { record.push(field); field = ``; }
		else if (char === `\n`) { record.push(field); records.push(record); record = []; field = ``; }
		else if (char !== `\r`) field += char;
	}
	if (field !== `` || record.length) { record.push(field); records.push(record); }
	return records;
};

export const validateStructuredData = payload => {
	const { models, results, benchmarks, modelResults, csv } = payload;
	if (!Array.isArray(models) || !models.length) fail(`no model records`);
	const byId = new Map();
	for (const model of models) {
		if (!model.id) fail(`empty model id`);
		if (byId.has(model.id)) fail(`duplicate model id: ${model.id}`);
		if (!model.name) fail(`empty model name: ${model.id}`);
		byId.set(model.id, model);
	}
	const benchmarkMap = new Map(benchmarks.map(benchmark => [benchmark.id, benchmark]));
	for (const model of models) {
		for (const id of Object.keys(model.grades))
			if (!benchmarkMap.has(id)) fail(`unknown benchmark id in grades: modelId=${model.id} benchmarkId=${id}`);
		if (model.benchmarkCount !== Object.keys(model.grades).length) fail(`benchmarkCount mismatch: modelId=${model.id}`);
	}
	if (modelResults) {
		const originals = new Map(modelResults.map(model => [model.name, model]));
		for (const model of models) {
			const original = originals.get(model.id);
			if (!original) fail(`model missing from Mei results: ${model.id}`);
			if (model.rank !== original.rank) fail(`rank mismatch: modelId=${model.id}`);
			if (model.score !== original.score) fail(`score mismatch: modelId=${model.id}`);
			if (model.cost !== (original.cost ?? null) || model.tokens !== (original.tokens ?? null))
				fail(`cost/tokens mismatch: modelId=${model.id}`);
			for (const [id, grade] of Object.entries(model.grades))
				if (original.grades[familyById.get(id)] !== grade)
					fail(`normalized grade mismatch: modelId=${model.id} benchmarkId=${id}`);
		}
	}
	if (!Array.isArray(results)) fail(`no benchmark result records`);
	const perModel = new Map(models.map(model => [model.id, 0]));
	for (const result of results) {
		const model = byId.get(result.modelId);
		if (!model) fail(`result references unknown model: ${result.modelId}`);
		if (!benchmarkMap.has(result.benchmarkId)) fail(`result references unknown benchmark: ${result.benchmarkId}`);
		if (!Number.isFinite(result.rawScore))
			fail(`Missing raw score:\nmodelId=${result.modelId}\nbenchmarkId=${result.benchmarkId}`);
		if (!Object.hasOwn(model.grades, result.benchmarkId) || !Number.isFinite(result.normalizedScore))
			fail(`Missing normalized grade:\nmodelId=${result.modelId}\nbenchmarkId=${result.benchmarkId}`);
		if (model.grades[result.benchmarkId] !== result.normalizedScore)
			fail(`normalized grade mismatch: modelId=${result.modelId} benchmarkId=${result.benchmarkId}`);
		if (result.tokens != null && !Number.isFinite(result.tokens))
			fail(`invalid tokens: modelId=${result.modelId} benchmarkId=${result.benchmarkId}`);
		if (result.costUsd != null && !Number.isFinite(result.costUsd))
			fail(`invalid costUsd: modelId=${result.modelId} benchmarkId=${result.benchmarkId}`);
		perModel.set(result.modelId, perModel.get(result.modelId) + 1);
	}
	for (const model of models)
		if (perModel.get(model.id) !== model.benchmarkCount)
			fail(`result count mismatch: modelId=${model.id}`);
	if (csv) {
		const modelColumns = 8 + benchmarks.length;
		const modelRows = parseCsv(csv.models);
		if (!modelRows.length || modelRows[0].length !== modelColumns) fail(`models.csv header column count`);
		for (const row of modelRows)
			if (row.length !== modelColumns) fail(`models.csv has inconsistent columns`);
		if (modelRows.length !== models.length + 1) fail(`models.csv row count`);
		const resultRows = parseCsv(csv.benchmarkResults);
		if (!resultRows.length || resultRows[0].length !== 6) fail(`benchmark-results.csv header column count`);
		for (const row of resultRows)
			if (row.length !== 6) fail(`benchmark-results.csv has inconsistent columns`);
		if (resultRows.length !== results.length + 1) fail(`benchmark-results.csv row count`);
	}
};

const readmeDocument = ({ models, results, benchmarks }) => `# Mei 结构化评分数据集

本目录由 \`npm run build\` 自动生成，请勿手动修改。

- schemaVersion: ${models.schemaVersion}
- generatedAt: ${models.generatedAt}
- source: ${models.source}
- sourceRevision: ${models.sourceRevision ?? `null`}

## 文件清单

| 文件 | 内容 |
|---|---|
| \`models.json\` | 模型综合评分与排名（${models.models.length} 个模型） |
| \`models.csv\` | 模型综合评分宽表，可用 Excel / Pandas 直接打开 |
| \`benchmark-results.json\` | 模型在各项 Benchmark 上的成绩明细（${results.results.length} 条） |
| \`benchmark-results.csv\` | 成绩明细长表，便于 SQL / Pandas 导入 |
| \`benchmarks.json\` | Benchmark 元数据（${benchmarks.benchmarks.length} 项） |

## models.json 字段

| 字段 | 说明 |
|---|---|
| \`id\` | 模型唯一 ID，复用 Mei 原有的模型标识规则 |
| \`name\` | 模型名称 |
| \`lab\` | 模型所属实验室或厂商 |
| \`rank\` | Mei 原始排名 |
| \`score\` | Mei 综合能力评分 |
| \`cost\` | Mei 相对成本指标，null 表示缺失 |
| \`tokens\` | Mei 相对 Token 消耗指标，null 表示缺失 |
| \`benchmarkCount\` | 该模型有有效成绩的 Benchmark 数量 |
| \`grades\` | 以 Benchmark ID 为键的 Mei 标准化成绩 |

## benchmark-results.json 字段

| 字段 | 说明 |
|---|---|
| \`modelId\` | 对应 models.json 中的 id |
| \`modelName\` | 模型名称 |
| \`lab\` | 模型所属实验室 |
| \`benchmarkId\` | 对应 benchmarks.json 中的 id |
| \`benchmarkName\` | Benchmark 名称 |
| \`sourceUrl\` | 项目记录的 Benchmark 来源 URL |
| \`rawScore\` | 原始 JSONC 数据中的 score |
| \`normalizedScore\` | Mei 标准化后的成绩，来自 models() 的 grades |
| \`tokens\` | 原始 Token 消耗，null 表示缺失 |
| \`costUsd\` | 原始美元成本，null 表示缺失 |

## 评分口径声明

本数据集由 Mei 项目构建流程生成。\`score\`、\`cost\`、\`tokens\` 和 \`grades\` 沿用 Mei 当前版本的定义与计算方式；它们不应在没有阅读项目方法学说明的情况下被解释为绝对能力分、真实美元成本或原始 Token 数。

\`benchmark-results\` 中的 \`rawScore\`、\`tokens\`、\`costUsd\` 来自原始 Benchmark 记录；\`normalizedScore\` 来自 Mei 的标准化结果。两者不可混用。

缺失值以 \`null\` 表示，CSV 中对应字段为空，不会被转换为 0。Benchmark 来源 URL 仅表示项目记录的来源入口，不代表该来源对每条数据提供实时验证。
`;

export const exportStructuredData = async ({ data, modelResults, outputDir, metadata }) => {
	const directory = outputDir instanceof URL ? new URL(`./`, outputDir) : outputDir;
	const target = name => directory instanceof URL ? new URL(name, directory) : join(directory, name);
	const base = metadataOf(metadata);
	const models = buildModelRecords(data, modelResults, base);
	const results = buildBenchmarkRecords(data, modelResults, base);
	const benchmarks = buildBenchmarkMetadata(data, base);
	const contents = {
		'models.json': `${JSON.stringify(models, null, 2)}\n`,
		'models.csv': buildModelsCsv(models.models, benchmarks.benchmarks.map(benchmark => benchmark.id)),
		'benchmark-results.json': `${JSON.stringify(results, null, 2)}\n`,
		'benchmark-results.csv': buildBenchmarkCsv(results.results),
		'benchmarks.json': `${JSON.stringify(benchmarks, null, 2)}\n`,
		'README.md': readmeDocument({ models, results, benchmarks }),
	};
	validateStructuredData({
		models: models.models,
		results: results.results,
		benchmarks: benchmarks.benchmarks,
		modelResults,
		csv: { models: contents[`models.csv`], benchmarkResults: contents[`benchmark-results.csv`] },
	});
	await mkdir(directory, { recursive: true });
	await Promise.all(Object.entries(contents).map(([name, content]) => writeFile(target(name), content)));
	return contents;
};
