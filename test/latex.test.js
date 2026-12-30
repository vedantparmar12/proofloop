import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.DATA_DIRECTORY = mkdtempSync(path.join(tmpdir(), 'proofloop-latex-test-'));
const { applyLatexEdits, compileLatex, importLatexProject, latexErrors, latexToText, tailorLatexProject } = await import('../src/latex.js');
const { readZip, writeZip } = await import('../src/zip.js');

const resume = `\\documentclass{article}
\\usepackage{hyperref}
\\begin{document}
\\section{Experience}
\\begin{itemize}
\\item Built payment APIs in Go used by 12 teams at Acme (2021--2024).
\\item Led migration of 30 services to Kubernetes.
\\end{itemize}
\\section{Skills}
Go, Python, PostgreSQL, Kubernetes % private note
\\end{document}
`;
const profile = { target_roles: 'Backend Engineer' };
const job = { title: 'Backend Engineer', company: 'Example', location: 'Remote', description: 'Go, Kubernetes, payments' };

function project() {
  return importLatexProject(writeZip({ 'main.tex': resume, 'sections/extra.tex': 'x', 'photo.png': Buffer.from([0, 1]) }));
}

// Fake compiler: fails when the source contains BREAK, otherwise writes a PDF.
function fakeRun(log = []) {
  return async (command, args, options) => {
    const { readFile, writeFile } = await import('node:fs/promises');
    const file = path.join(options.cwd, args.at(-1));
    const source = await readFile(file, 'utf8');
    log.push({ command, source });
    if (source.includes('BREAK')) {
      await writeFile(path.join(options.cwd, path.basename(file).replace(/\.tex$/, '.log')), '! Undefined control sequence.\nl.7 \\BREAK\n');
      throw Object.assign(new Error('failed'), { exitCode: 1 });
    }
    // Real engines write output into the working folder under the main file's base name.
    await writeFile(path.join(options.cwd, path.basename(file).replace(/\.tex$/, '.pdf')), '%PDF-1.4 fake');
  };
}

test('imports an Overleaf ZIP, finds main.tex and extracts readable text', () => {
  const imported = project();
  assert.equal(imported.mainFile, 'main.tex');
  assert.equal(imported.files.size, 3);
  assert.match(imported.text, /Built payment APIs in Go used by 12 teams/);
  assert.doesNotMatch(imported.text, /private note|\\item|\\section/);
  assert.match(latexToText('\\begin{document}50\\% faster \\& cheaper\\end{document}'), /50% faster & cheaper/);
});

test('rejects ZIPs without a main file or with several unnamed ones', () => {
  assert.throws(() => importLatexProject(writeZip({ 'notes.txt': 'hi' })), /No main \.tex/);
  assert.throws(() => importLatexProject(writeZip({ 'a.tex': resume, 'b.tex': resume })), /several main \.tex files/);
});

test('applies safe edits and skips unsafe, unmatched, duplicate or unbalanced ones', () => {
  const result = applyLatexEdits(resume, [
    { find: 'Built payment APIs in Go', replace: 'Designed and built payment APIs in Go & gRPC', reason: 'payments focus' },
    { find: 'Kubernetes.', replace: 'Kubernetes \\input{/etc/passwd}.' },
    { find: 'Does not exist', replace: 'x' },
    { find: 'Kubernetes', replace: 'K8s' },
    { find: 'Led migration', replace: 'Led {migration' },
    { find: '\\usepackage{hyperref}', replace: '' },
    { find: 'PostgreSQL', replace: 'PostgreSQL, 99% uptime' },
  ]);
  for (const sneaky of ['^^5cinput{/etc/passwd}', '\\includegraphics{/etc/hosts}', '\\lstinputlisting{~/.ssh/id_rsa}', '\\import{/}{x}']) {
    assert.equal(applyLatexEdits(resume, [{ find: 'Go, Python', replace: `Go, Python ${sneaky}` }]).rejected[0]?.reason, 'Replacement adds a command that is not allowed', sneaky);
  }
  assert.equal(result.applied.length, 2);
  assert.match(result.source, /Designed and built payment APIs in Go \\& gRPC/);
  assert.match(result.source, /PostgreSQL, 99\\% uptime/);
  assert.match(result.source, /\\usepackage\{hyperref\}/, 'preamble is never edited');
  assert.deepEqual(result.rejected.map((item) => item.reason), [
    'Replacement adds a command that is not allowed',
    'Text not found in the resume body',
    'Text appears more than once',
    'Replacement would unbalance braces',
    'Text not found in the resume body',
  ]);
  assert.deepEqual(result.warnings, ['New number "99" is not in your original resume. Check it is true.']);
});

test('compiles with shell escape off and reports missing compilers and readable errors', async () => {
  const log = [];
  let environment;
  await compileLatex(project().files, 'main.tex', { engine: 'pdflatex', run: async (command, args, options) => { environment = options.env; await fakeRun()(command, args, options); } });
  assert.deepEqual([environment.shell_escape, environment.openin_any, environment.openout_any], ['f', 'p', 'p'], 'TeX may not read or write outside the project');
  const ok = await compileLatex(project().files, 'main.tex', { engine: 'pdflatex', run: fakeRun(log) });
  assert.equal(ok.ok, true);
  assert.equal(ok.pdf.subarray(0, 4).toString(), '%PDF');
  assert.equal(log.length, 2, 'pdflatex runs twice for references');
  const missing = await compileLatex(project().files, 'main.tex', { run: async () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); } });
  assert.equal(missing.missingEngine, true);
  assert.match(missing.errors[0], /Install Tectonic/);
  assert.deepEqual(latexErrors('foo\n! Missing $ inserted.\nl.12 a_b\n'), ['! Missing $ inserted. l.12 a_b']);
});

test('tailors, then repairs a compile failure with a second model call', async () => {
  const replies = [
    { summary: 'Payments first', edits: [{ find: 'Built payment APIs', replace: 'Built payment APIs \\textbf{BREAK}' }] },
    { summary: 'fix', edits: [{ find: ' \\textbf{BREAK}', replace: '' }] },
  ];
  const result = await tailorLatexProject(project(), profile, job, {
    engine: 'pdflatex', run: fakeRun(), generateJson: async () => replies.shift(),
  });
  assert.equal(result.compile.ok, true);
  assert.equal(result.repairs.length, 1);
  assert.equal(result.fallback, false);
  assert.ok(result.pdf);
  assert.equal(readZip(result.zip).size, 3, 'images and other files are kept');
});

test('falls back to the original resume when repair fails, and survives model errors', async () => {
  const broken = { summary: 'x', edits: [{ find: 'Built payment APIs', replace: 'BREAK payment APIs' }] };
  const result = await tailorLatexProject(project(), profile, job, {
    engine: 'pdflatex', run: fakeRun(), generateJson: async () => broken,
  });
  assert.equal(result.fallback, true);
  assert.equal(result.source, resume);
  assert.equal(result.compile.ok, true);
  assert.match(result.warnings.at(-1), /original resume was kept/);

  const offline = await tailorLatexProject(project(), profile, job, {
    engine: 'pdflatex', run: fakeRun(), generateJson: async () => { throw new Error('Ollama is not reachable'); },
  });
  assert.equal(offline.source, resume);
  assert.equal(offline.compile.ok, true);
  assert.match(offline.warnings[0], /could not tailor the resume \(Ollama is not reachable\)/);
});

test('compiles a main file in a subfolder from the project root, like Overleaf', async () => {
  const calls = [];
  const imported = importLatexProject(writeZip({ 'src/main.tex': resume, 'img/logo.png': Buffer.from([1]) }));
  assert.equal(imported.mainFile, 'src/main.tex');
  const result = await compileLatex(imported.files, imported.mainFile, {
    engine: 'pdflatex',
    run: async (command, args, options) => { calls.push({ cwd: options.cwd, file: args.at(-1) }); await fakeRun()(command, args, options); },
  });
  assert.equal(result.ok, true);
  assert.equal(calls[0].file, path.join('src', 'main.tex'));
  assert.ok(!calls[0].cwd.endsWith('src'), 'runs from the project root');
});
