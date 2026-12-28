(function () {
  function getItems(recipe) {
    const steps = (Array.isArray(recipe.steps) ? recipe.steps : [])
      .map((text, index) => ({ type: "step", index, text: String(text ?? "") }));
    const sections = (Array.isArray(recipe.sections) ? recipe.sections : [])
      .map((section, index) => ({
        type: "section", index, text: String(section?.title ?? ""),
        stepIndex: Math.max(0, Math.min(steps.length, Math.floor(Number(section?.stepIndex) || 0)))
      }));
    const tips = (Array.isArray(recipe.tips) ? recipe.tips : [])
      .map((text, index) => ({ type: "tip", index, text: String(text ?? "") }));
    const markers = new Map();
    sections.forEach(section => {
      if (!markers.has(section.stepIndex)) markers.set(section.stepIndex, []);
      markers.get(section.stepIndex).push(section);
    });
    const fallback = [];
    for (let index = 0; index <= steps.length; index += 1) {
      fallback.push(...(markers.get(index) || []));
      if (index < steps.length) fallback.push(steps[index]);
    }
    fallback.push(...tips);
    const catalog = { step: steps, section: sections, tip: tips };
    const items = [];
    const seen = new Set();
    for (const reference of Array.isArray(recipe.instructionOrder) ? recipe.instructionOrder : []) {
      if (!["step", "section", "tip"].includes(reference?.type) || !Number.isInteger(reference.index)) continue;
      const item = catalog[reference.type][reference.index];
      const key = reference.type + ":" + reference.index;
      if (!item || seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
    for (const item of fallback) {
      if (!seen.has(item.type + ":" + item.index)) items.push(item);
    }
    return items;
  }

  function toRecipe(items) {
    const result = { steps: [], sections: [], tips: [], instructionOrder: [] };
    for (const item of items) {
      let index;
      if (item.type === "step") {
        index = result.steps.length;
        result.steps.push(String(item.text ?? ""));
      } else if (item.type === "section") {
        index = result.sections.length;
        result.sections.push({ title: String(item.text ?? ""), stepIndex: result.steps.length });
      } else if (item.type === "tip") {
        index = result.tips.length;
        result.tips.push(String(item.text ?? ""));
      } else continue;
      result.instructionOrder.push({ type: item.type, index });
    }
    return result;
  }

  function getCookingSteps(recipe) {
    const steps = [];
    let section = "";
    let current = null;
    let pendingTips = [];
    for (const item of getItems(recipe)) {
      if (!item.text.trim()) continue;
      if (item.type === "section") {
        section = item.text;
        current = null;
      } else if (item.type === "tip") {
        if (current) current.tips.push(item.text);
        else pendingTips.push(item.text);
      } else {
        current = { text: item.text, section, tips: pendingTips };
        pendingTips = [];
        steps.push(current);
      }
    }
    if (pendingTips.length && steps.length) steps[steps.length - 1].tips.push(...pendingTips);
    return steps;
  }

  const model = { getItems, toRecipe, getCookingSteps };
  if (typeof module !== "undefined" && module.exports) module.exports = model;
  else globalThis.RecipeInstructions = model;
})();
