import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { files, sites, identity, load, models } from '../source/index.js';
import {
	buildBenchmarkCsv,
	buildBenchmarkMetadata,
	buildBenchmarkRecords,
	buildModelRecords,
	buildModelsCsv,
	exportStructuredData,
	parseCsv,
	validateStructuredData,
} from '../source/export.js';

const data = await load();
const list = models(data);
const metadata = {
	schemaVersion: `1.0.0`,
	generatedAt: `2026-12-01T00:00:00.000Z`,
	source: `mei`,
	sourceRevision: null,
};

const build = () => ({
	models: buildModelRecords(data, list, metadata),
	results: buildBenchmarkRecords(data, list, metadata),
	benchmarks: buildBenchmarkMetadata(data, metadata),
});

test(`model records reuse Mei identity, rank and scores`, () => {
	const output = buildModelRecords(data, list, metadata);
	assert.equal(output.models.length, list.length);
	for (let index = 0; index < list.length; index++) {
		assert.equal(output.models[index].id, list[index].name);
		assert.equal(output.models[index].name, list[index].name);
		assert.equal(output.models[index].rank, list[index].rank);
		assert.equal(output.models[index].score, list[index].score);
		assert.equal(output.models[index].cost, list[index].cost);
		assert.equal(output.models[index].tokens, list[index].tokens);
	}
	assert.equal(list[0].name, identity({ name: `Claude`, tier: `Fable`, series: `5.2`, lab: `Anthropic` }));
});

test(`grades are re-keyed to benchmark ids without changing Mei values`, () => {
	const original = list[0];
	const record = buildModelRecords(data, list, metadata).models[0];
	const expectedIds = Object.keys(files).filter(id => Object.hasOwn(original.grades, files[id]));
	assert.deepEqual(Object.keys(record.grades), expectedIds);
	assert.equal(record.benchmarkCount, Object.keys(original.grades).length);
	for (const [id, grade] of Object.entries(record.grades)) {
		assert.equal(grade, original.grades[files[id]], `grade mismatched for ${id}`);
	}
});

test(`benchmark results pair raw scores with the matching normalized grades`, () => {
	const { results } = build();
	assert.equal(results.results.length, data.reduce((total, entry) => total + entry.rows.length, 0));
	const raw = data.find(entry => entry.family === `FrontierSWE`).rows.find(row => identity(row) === `Muse Wonder`);
	const model = list.find(entry => entry.name === `Muse Wonder`);
	const result = results.results.find(entry => entry.modelId === `Muse Wonder` && entry.benchmarkId === `swe`);
	assert.ok(result);
	assert.equal(result.rawScore, raw.score);
	assert.equal(result.normalizedScore, model.grades[`FrontierSWE`]);
	assert.notEqual(result.rawScore, result.normalizedScore);
	assert.equal(result.benchmarkName, files.swe);
	assert.equal(result.sourceUrl, sites[`FrontierSWE`]);
});

test(`null raw values stay null in JSON and empty in CSV`, () => {
	const { results } = build();
	assert.ok(results.results.some(result => result.tokens === null));
	assert.ok(results.results.some(result => result.costUsd === null));
	const rows = parseCsv(buildBenchmarkCsv(results.results));
	for (const result of results.results.filter(entry => entry.tokens === null || entry.costUsd === null)) {
		const row = rows.find(entry => entry[0] === result.modelId && entry[1] === result.benchmarkId);
		assert.equal(row[2], String(result.rawScore));
		assert.equal(row[3], String(result.normalizedScore));
		assert.equal(row[4], result.tokens === null ? `` : String(result.tokens));
		assert.equal(row[5], result.costUsd === null ? `` : String(result.costUsd));
	}
});

test(`CSV escapes commas, quotes and newlines`, () => {
	const models = [{
		id: `m,1`, name: `M "Q"`, lab: `Lab\nTwo`, rank: 1,
		score: 1, cost: null, tokens: 0, benchmarkCount: 0, grades: {},
	}];
	const rows = parseCsv(buildModelsCsv(models, []));
	assert.deepEqual(rows[0], [`model_id`, `model_name`, `lab`, `rank`, `score`, `cost`, `tokens`, `benchmark_count`]);
	assert.deepEqual(rows[1], [`m,1`, `M "Q"`, `Lab\nTwo`, `1`, `1`, ``, `0`, `0`]);
});

test(`validation rejects broken records and accepts the real dataset`, () => {
	const payload = build();
	const valid = {
		models: payload.models.models,
		results: payload.results.results,
		benchmarks: payload.benchmarks.benchmarks,
		modelResults: list,
		csv: {
			models: buildModelsCsv(payload.models.models, payload.benchmarks.benchmarks.map(benchmark => benchmark.id)),
			benchmarkResults: buildBenchmarkCsv(payload.results.results),
		},
	};
	assert.doesNotThrow(() => validateStructuredData(valid));

	const wrongGrade = structuredClone(valid);
	wrongGrade.results[0].normalizedScore += 1;
	assert.throws(() => validateStructuredData(wrongGrade), /normalized grade mismatch/);

	const duplicate = structuredClone(valid);
	duplicate.models[1].id = duplicate.models[0].id;
	assert.throws(() => validateStructuredData(duplicate), /duplicate model id/);

	const unknownBenchmark = structuredClone(valid);
	unknownBenchmark.results[0].benchmarkId = `unknown`;
	assert.throws(() => validateStructuredData(unknownBenchmark), /unknown benchmark/);

	const brokenCsv = structuredClone(valid);
	brokenCsv.csv.benchmarkResults = `a,b\n1,2\n`;
	assert.throws(() => validateStructuredData(brokenCsv), /header column count/);
});

test(`exportStructuredData writes all six files and they round-trip`, async () => {
	const directory = await mkdtemp(join(tmpdir(), `mei-export-`));
	const contents = await exportStructuredData({ data, modelResults: list, outputDir: directory, metadata });
	const names = [`models.json`, `models.csv`, `benchmark-results.json`, `benchmark-results.csv`, `benchmarks.json`, `README.md`];
	assert.deepEqual(Object.keys(contents).sort(), [...names].sort());
	for (const name of names) {
		assert.equal(await readFile(join(directory, name), `utf8`), contents[name]);
	}
	const modelFile = JSON.parse(contents[`models.json`]);
	const resultFile = JSON.parse(contents[`benchmark-results.json`]);
	const benchmarkFile = JSON.parse(contents[`benchmarks.json`]);
	assert.equal(modelFile.models.length, list.length);
	assert.equal(resultFile.results.length, 265);
	assert.equal(benchmarkFile.benchmarks.length, Object.keys(files).length);
	assert.equal(modelFile.generatedAt, metadata.generatedAt);
	assert.equal(modelFile.sourceRevision, null);
	assert.match(contents[`README.md`], /评分口径声明/);
	assert.equal(parseCsv(contents[`models.csv`]).length, list.length + 1);
	assert.equal(parseCsv(contents[`benchmark-results.csv`]).length, resultFile.results.length + 1);
});
