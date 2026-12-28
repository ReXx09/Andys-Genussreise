import assert from 'node:assert/strict';
import { it } from 'node:test';
import instructions from '../../recipe-instructions.js';

it('ordnet ältere Rezepte anhand der Abschnittspositionen und erhält alle Tipps', () => {
  const recipe = {
    steps: ['Mischen', 'Backen'],
    sections: [{ title: 'Ofen', stepIndex: 1 }, { title: 'Teig', stepIndex: 0 }],
    tips: ['Abkühlen lassen.']
  };
  assert.deepEqual(instructions.getItems(recipe).map(item => item.text),
    ['Teig', 'Mischen', 'Ofen', 'Backen', 'Abkühlen lassen.']);
});

it('erhält gemischte Einträge, doppelte Schritttexte und leere Entwürfe beim Speichern', () => {
  const items = [
    { type: 'section', text: 'Teig' },
    { type: 'step', text: 'Rühren' },
    { type: 'tip', text: '' },
    { type: 'section', text: 'Füllung' },
    { type: 'step', text: 'Rühren' },
    { type: 'tip', text: 'Kühl verarbeiten.' }
  ];
  const recipe = instructions.toRecipe(items);
  assert.deepEqual(recipe.steps, ['Rühren', 'Rühren']);
  assert.deepEqual(recipe.sections, [{ title: 'Teig', stepIndex: 0 }, { title: 'Füllung', stepIndex: 1 }]);
  assert.deepEqual(instructions.getItems(recipe).map(({ type, text }) => ({ type, text })), items);
});

it('berechnet die Abschnittsposition nach dem Verschieben eines Trenners neu', () => {
  const recipe = instructions.toRecipe([
    { type: 'step', text: 'Schneiden' },
    { type: 'step', text: 'Kochen' },
    { type: 'section', text: 'Servieren' },
    { type: 'step', text: 'Anrichten' }
  ]);
  assert.deepEqual(recipe.sections, [{ title: 'Servieren', stepIndex: 2 }]);
  assert.deepEqual(instructions.getCookingSteps(recipe).map(step => step.section), ['', '', 'Servieren']);
});

it('ignoriert ungültige und doppelte Verweise und verliert keine übrigen Inhalte', () => {
  const recipe = {
    steps: ['A', 'B'], tips: ['Tipp'],
    instructionOrder: [
      { type: 'step', index: 1 }, { type: 'step', index: 1 },
      { type: 'unknown', index: 0 }, { type: 'tip', index: -1 }, null
    ]
  };
  assert.deepEqual(instructions.getItems(recipe).map(item => item.text), ['B', 'A', 'Tipp']);
});

it('zeigt Tipps beim zugehörigen Kochschritt und zählt ausschließlich ausgefüllte Schritte', () => {
  const recipe = instructions.toRecipe([
    { type: 'section', text: 'Vorbereitung' },
    { type: 'tip', text: 'Bereitlegen.' },
    { type: 'step', text: '' },
    { type: 'step', text: 'Schneiden' },
    { type: 'tip', text: 'Fein würfeln.' },
    { type: 'section', text: 'Garen' },
    { type: 'step', text: 'Kochen' }
  ]);
  assert.deepEqual(instructions.getCookingSteps(recipe), [
    { text: 'Schneiden', section: 'Vorbereitung', tips: ['Bereitlegen.', 'Fein würfeln.'] },
    { text: 'Kochen', section: 'Garen', tips: [] }
  ]);
});
