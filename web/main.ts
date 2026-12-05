import { loadPyodide } from 'pyodide'

import { autocompletion } from '@codemirror/autocomplete'
import { python } from '@codemirror/lang-python'
import { Compartment, Prec } from '@codemirror/state'
import { keymap, lineNumbers } from '@codemirror/view'
import { EditorView, basicSetup } from 'codemirror'

import * as LZString from "lz-string"

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import pseudocodeDictionaryPythonCode from '../pytopseu/dictionaries/pseudocode_dictionary.py'
// @ts-ignore
import englishPseudocodeDictionaryPythonCode from '../pytopseu/dictionaries/english_pseudocode_dictionary.py'
// @ts-ignore
import frenchPseudocodeDictionaryPythonCode from '../pytopseu/dictionaries/french_pseudocode_dictionary.py'
// @ts-ignore
import commonPythonCode from '../pytopseu/common.py'
// @ts-ignore
import pyToPseuPythonCode from '../pytopseu/pytopseu.py'
// @ts-ignore
import initPythonCode from '../pytopseu/__init__.py'
/* eslint-enable @typescript-eslint/ban-ts-comment */

type InitPyodide = ReturnType<typeof loadPyodide>

// Keep in sync with Python type declaration
type AnnotationResult = {
    input_had_preamble: boolean
    input_continuations: number[]
    output: string[]
    output_continuations: number[]
}

let initPyodide: InitPyodide

const BASE_EXTERNAL_PACKAGES = ['typing-extensions']

async function main() {
    const doLoadPyodide = (globalThis as any).loadPyodide as typeof loadPyodide

    let changeListenerTimeoutHandle: number | undefined = undefined

    let updateAnnotations: () => Promise<void>
    let saveToURL: () => Promise<void>

    let ignoreUpdate = false

    let browserLang = (navigator.language ?? (navigator as any).userLanguage)?.toLowerCase()
    if (browserLang && browserLang.length >= 2) {
        browserLang = browserLang.substring(0, 2)
    }

    const url = new URL(window.location.href)
    const lang = url.searchParams.get('l')
    const currentLang = lang ?? browserLang ?? "en"

    const clearLineAndUpdateListener = EditorView.updateListener.of((update) => {
        if (ignoreUpdate || !update.docChanged) {
            return
        }

        if (changeListenerTimeoutHandle) {
            clearTimeout(changeListenerTimeoutHandle)
        }
        const sel = update.state.selection.asSingle().main
        if (!sel.empty) {
            return
        }

        const line = update.state.doc.lineAt(sel.anchor)
        const selCol = sel.anchor - line.from
        const lineText = line.text
        const Marker = "#│"
        const markerPos = lineText.indexOf(Marker)
        if (markerPos !== -1) {
            let lastCharToInclude = markerPos - 1
            while (lineText[lastCharToInclude] === ' ') {
                lastCharToInclude--
            }
            ignoreUpdate = true
            const newLineText = lineText.substring(0, lastCharToInclude + 1)
            try {
                editor.dispatch(editor.state.update({
                    changes: { from: line.from, to: line.to, insert: newLineText },
                    selection: { anchor: line.from + Math.min(selCol, newLineText.length) }
                }))
            } finally {
                ignoreUpdate = false
            }
        }
        changeListenerTimeoutHandle = setTimeout(updateAnnotations, 1000)
    })

    const initialCode = currentLang === "en" ? "# Type your code below\n" : "# Tapez votre code ci-dessous\n"

    const editableCompartment = new Compartment()

    const editor = new EditorView({
        doc: initialCode,
        selection: { anchor: initialCode.length },
        extensions: [
            basicSetup,
            editableCompartment.of(EditorView.editable.of(true)), // initially editable
            lineNumbers(),
            python(),
            autocompletion(),
            clearLineAndUpdateListener,
            Prec.highest(
                keymap.of([
                    { key: "Ctrl-u", mac: "Cmd-u", run: () => { updateAnnotations(); return true } },
                    { key: "Ctrl-s", mac: "Cmd-s", run: () => { saveToURL(); return true } },
                ])
            ),
            EditorView.theme({
                "&": {
                    fontSize: "14pt",
                    border: "2px solid lightgray"
                },
                ".cm-content": {
                    fontFamily: "JetBrains Mono, Menlo, Monaco, Lucida Console, monospace",
                },
                ".cm-line, .cm-gutterElement": {
                    height: "24px",
                },
            }),
        ],
        parent: document.body,
    })

    function toggleReadOnly(readOnly?: boolean) {
        readOnly ??= !editor.state.facet(EditorView.editable)
        editor.dispatch({
            effects: editableCompartment.reconfigure(
                EditorView.editable.of(readOnly) // flip it
            )
        })
    }

    async function updateAnnotationsFor(userCode: string) {
        try {
            const pyodide = await initPyodide
            let runResult = await pyodide.runPythonAsync(
                'import pytopseu\n' +
				'pytopseu.annotate_code_and_get_as_json(' +
					`${JSON.stringify(userCode)}, ` +
					`${JSON.stringify(currentLang)}, ` +
					'underline_variable_names=True' +
				')'
            );
            if (typeof runResult === "object" && "toJs" in runResult) {
                runResult = runResult.toJs()
                if ("target" in runResult) {
                    runResult = runResult.target
                }
            }
            if (typeof runResult === "string") {
                const annotationResult = JSON.parse(runResult) as AnnotationResult
                // console.log("Annotated:")
                // console.log(annotationResult)

                const oldSelPos = editor.state.selection.main.from
                const oldLine = editor.state.doc.lineAt(oldSelPos)
                const oldCol = oldSelPos - oldLine.from
                // console.log({ oldSelPos, oldLine, oldLineNumber: oldLine.number, oldCol })
                ignoreUpdate = true
                try {
                    editor.dispatch(editor.state.update({
                        changes: { from: 0, to: editor.state.doc.length, insert: annotationResult.output.join("\n") },
                    }))
                    const newLineNumber = oldLine.number + (annotationResult.input_had_preamble ? 0 : 4)
                    let newLineDelta = 0
                    for (const continuation of annotationResult.input_continuations) {
                        if (continuation <= newLineNumber) {
                            newLineDelta--
                        } else {
                            break
                        }
                    }
                    for (const continuation of annotationResult.output_continuations) {
                        if (continuation <= newLineNumber) {
                            newLineDelta++
                        } else {
                            break
                        }
                    }
                    const newLine = editor.state.doc.line(newLineNumber + newLineDelta)
                    const newSelPos = newLine.from + oldCol
                    // console.log({ newLine, newLineDelta, newLineNumber: newLineNumber, newSelPos })
                    editor.dispatch(editor.state.update({
                        selection: { anchor: newSelPos }
                    }))
                } finally {
                    ignoreUpdate = false
                }
            } else {
                console.log(runResult)
            }
        } catch (e) {
            console.error(e)
        }
    }

    updateAnnotations = async () => {
        return updateAnnotationsFor(editor.state.doc.toString())
    }

    saveToURL = async () => {
        const userCode = editor.state.doc.toString()
        const compressed = LZString.compressToEncodedURIComponent(userCode)
        const url = new URL(window.location.href)
        url.searchParams.set('t', compressed)
        window.history.replaceState({}, '', url.toString())
    }


    const editorStyle = editor.dom.style
    editorStyle.height = '100%'


    // const buttons = document.getElementById('buttons')!

    // const annotateButton = document.createElement('button')
    // annotateButton.textContent = 'Annotate'
    // annotateButton.onclick = updateAnnotations

    // buttons.appendChild(annotateButton)

    // load pyodide and external packages
    initPyodide = doLoadPyodide()
        .then((pyodide) => {
            return pyodide.loadPackage(BASE_EXTERNAL_PACKAGES).then(() => {
                return pyodide
            })
        })
        .then(async pyodide => {
            pyodide.FS.mkdir('/app');
            pyodide.FS.mkdir('/app/pytopseu');
            pyodide.FS.mkdir('/app/pytopseu/dictionaries');

            pyodide.FS.writeFile('/app/pytopseu/dictionaries/pseudocode_dictionary.py', pseudocodeDictionaryPythonCode);
            pyodide.FS.writeFile('/app/pytopseu/dictionaries/english_pseudocode_dictionary.py', englishPseudocodeDictionaryPythonCode);
            pyodide.FS.writeFile('/app/pytopseu/dictionaries/french_pseudocode_dictionary.py', frenchPseudocodeDictionaryPythonCode);

            pyodide.FS.writeFile('/app/pytopseu/common.py', commonPythonCode);
            pyodide.FS.writeFile('/app/pytopseu/pytopseu.py', pyToPseuPythonCode);
            pyodide.FS.writeFile('/app/pytopseu/__init__.py', initPythonCode);

            await pyodide.runPythonAsync('import sys\nsys.path.append("/app")');

            return pyodide;
        });



    let initialCodeFromParam: string | undefined = undefined
    const compressedCode = url.searchParams.get('t')
    if (compressedCode) {
        const code = LZString.decompressFromEncodedURIComponent(compressedCode)
        if (code) {
            initialCodeFromParam = code
            editor.dispatch(editor.state.update({
                changes: { from: 0, to: editor.state.doc.length, insert: "# Loading code..." },
            }))

            toggleReadOnly(false)
        }
    }


    // check if there is code to preload the editor with in the URL
    initPyodide.then(() => {
        if (initialCodeFromParam) {
            updateAnnotationsFor(initialCodeFromParam).then(() => {
                // move cursor to end
                editor.dispatch(editor.state.update({
                    selection: { anchor: editor.state.doc.length }
                }))
                toggleReadOnly(true)
            })
        }
    })

    // set focus to editor
    editor.focus()
}


// async function initPyodideAndLoadPackages() {
//     const pyodide = await doLoadPyodide();
//     await pyodide.loadPackage(BASE_EXTERNAL_PACKAGES);
//     return pyodide;
// }


// function preambleLength(doc: Text): number {
//     if (doc.lines < 5 || !doc.line(1).text.startsWith('"""') || !doc.line(4).text.startsWith('"""') || !doc.line(3).text.startsWith("---") || !doc.line(2).text.startsWith("Source")) {
//         return 0
//     }
//     return doc.line(5).from
// }

main()
