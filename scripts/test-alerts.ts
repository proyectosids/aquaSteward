import assert from "assert";
import Deposit from "../src/domain/entities/deposit";
import { formatCleanNumber } from "../src/domain/utils/number-utils";
import { evaluateThreshold, evaluateRuleTransition, getEffectiveAlertRules, getOuterExtreme } from "../src/domain/utils/threshold-utils";

// Inclusión exacta: 3000 NTU con límite 3000 sí dispara alerta con mensaje exacto.
const exactMax = evaluateThreshold(3000, undefined, 3000, "Tinaco", "NTU");
assert.equal(exactMax.isTriggered, true);
assert.equal(exactMax.message, "Tinaco alcanzó el máximo: 3000/3000 NTU");
assert.equal(evaluateThreshold(100, 10, 100, "Tinaco", "%").isTriggered, true);
assert.equal(evaluateThreshold(10, 10, 90, "Tinaco", "%").isTriggered, true);
assert.equal(evaluateThreshold(50, 10, 90, "Tinaco", "%").isTriggered, false);
assert.equal(evaluateThreshold(92, 10, 90, "Tinaco", "%").message, "Tinaco superó el máximo: 92/90 %");
assert.equal(evaluateThreshold(8, 10, 90, "Tinaco", "%").message, "Tinaco bajó del mínimo: 8/10 %");

// Transición con disparo único e histéresis para nivel (banda 3%).
let triggered = false;
let res = evaluateRuleTransition(90, "HC-SR04", { condition: "gte", value: 85 }, triggered, "Tinaco", "%");
assert.equal(res.shouldNotify, true);
triggered = res.nextTriggered;
assert.equal(triggered, true);

// Sigue en 90% -> no vuelve a notificar.
res = evaluateRuleTransition(90, "HC-SR04", { condition: "gte", value: 85 }, triggered, "Tinaco", "%");
assert.equal(res.shouldNotify, false);
assert.equal(res.nextTriggered, true);

// Baja a 84% (dentro de histéresis de 3%) -> sigue armada, no re-dispara al subir a 85%.
res = evaluateRuleTransition(84, "HC-SR04", { condition: "gte", value: 85 }, triggered, "Tinaco", "%");
assert.equal(res.nextTriggered, true);
res = evaluateRuleTransition(85, "HC-SR04", { condition: "gte", value: 85 }, res.nextTriggered, "Tinaco", "%");
assert.equal(res.shouldNotify, false);

// Baja a 82% -> se rearma; al volver a 85% vuelve a notificar.
res = evaluateRuleTransition(82, "HC-SR04", { condition: "gte", value: 85 }, triggered, "Tinaco", "%");
assert.equal(res.nextTriggered, false);
res = evaluateRuleTransition(85, "HC-SR04", { condition: "gte", value: 85 }, res.nextTriggered, "Tinaco", "%");
assert.equal(res.shouldNotify, true);

// Turbidez 3000 NTU exacta con regla personalizada.
const turbRes = evaluateRuleTransition(3000, "TS300B", { condition: "gte", value: 3000 }, false, "Tinaco", "NTU");
assert.equal(turbRes.shouldNotify, true);
assert.equal(turbRes.message, "Tinaco alcanzó 3000 NTU");

// Regla exacta (=) con rearme por histéresis y detección de cruce (86 -> 99 cruza 95).
const eqHit = evaluateRuleTransition(50, "HC-SR04", { condition: "eq", value: 50 }, false, "Tinaco", "%");
assert.equal(eqHit.shouldNotify, true);
assert.equal(eqHit.message, "Tinaco alcanzó 50 %");
assert.equal(evaluateRuleTransition(50, "HC-SR04", { condition: "eq", value: 50 }, true, "Tinaco", "%").shouldNotify, false);
assert.equal(evaluateRuleTransition(52, "HC-SR04", { condition: "eq", value: 50 }, true, "Tinaco", "%").nextTriggered, true);
assert.equal(evaluateRuleTransition(53, "HC-SR04", { condition: "eq", value: 50 }, true, "Tinaco", "%").nextTriggered, false);
const crossUp = evaluateRuleTransition(99, "HC-SR04", { condition: "eq", value: 95 }, false, "Tinaco", "%", 86);
assert.equal(crossUp.shouldNotify, true);
assert.equal(crossUp.message, "Tinaco alcanzó 95 % (actual: 99 %)");
const crossDownFar = evaluateRuleTransition(80, "HC-SR04", { condition: "eq", value: 95 }, false, "Tinaco", "%", 99);
assert.equal(crossDownFar.shouldNotify, false);
const crossDownNear = evaluateRuleTransition(91, "HC-SR04", { condition: "eq", value: 95 }, false, "Tinaco", "%", 99);
assert.equal(crossDownNear.shouldNotify, true);
assert.equal(crossDownNear.message, "Tinaco alcanzó 95 % (actual: 91 %)");

// Reglas efectivas: prioriza alert_rules; si no existen, usa min_value/max_value.
assert.equal(getEffectiveAlertRules({ min_value: 10, max_value: 90 }).length, 2);
assert.deepEqual(
    getEffectiveAlertRules({ min_value: 10, max_value: 90, alert_rules: [{ condition: "lte", value: 20 }] }),
    [{ condition: "lte", value: 20 }]
);

// Validación de límite máximo de 4 reglas por sensor.
const baseDeposit = {
    name: "Tinaco",
    ip: "D4:8A:FC:A5:B0:D4",
    capacity: 1000,
    installation_height: 120,
    fill_gap: 10,
    latitude: 19.4,
    longitude: -99.1
};
assert.doesNotThrow(() => new Deposit({
    ...baseDeposit,
    sensors: [{
        type: "HC-SR04",
        state: true,
        unit: "%",
        min_value: 10,
        max_value: 90,
        alert_rules: [
            { condition: "lte", value: 20 },
            { condition: "lte", value: 50 },
            { condition: "gte", value: 90 },
            { condition: "gte", value: 100 }
        ]
    }]
}).validate());

assert.throws(() => new Deposit({
    ...baseDeposit,
    sensors: [{
        type: "HC-SR04",
        state: true,
        unit: "%",
        min_value: 10,
        max_value: 90,
        alert_rules: [
            { condition: "lte", value: 10 },
            { condition: "lte", value: 20 },
            { condition: "lte", value: 50 },
            { condition: "gte", value: 90 },
            { condition: "gte", value: 100 }
        ]
    }]
}).validate());

// Normalización en Deposit: orden ascendente, deduplicado y redondeo a 1 decimal.
const sortedDeposit = new Deposit({
    ...baseDeposit,
    sensors: [{
        type: "PH-4502C",
        state: true,
        unit: "pH",
        min_value: 6.49999,
        max_value: 9.799999999999999,
        alert_rules: [
            { condition: "eq", value: 9.799999999999999 },
            { condition: "eq", value: 5.00001 },
            { condition: "eq", value: 9.8 },
        ]
    }]
});
assert.equal(sortedDeposit.sensors[0].min_value, 6.5);
assert.equal(sortedDeposit.sensors[0].max_value, 9.8);
assert.deepEqual(sortedDeposit.sensors[0].alert_rules, [
    { condition: "eq", value: 5 },
    { condition: "eq", value: 9.8 },
]);
assert.equal(formatCleanNumber(5.00001), "5");
assert.equal(formatCleanNumber(9.799999999999999), "9.8");

// Verifica que subdocumentos tipo Mongoose con toObject() conserven type y state.
const mongooseLikeDeposit = new Deposit({
    ...baseDeposit,
    sensors: [{
        toObject: () => ({ type: "HC-SR04", state: true, unit: "%", min_value: 10, max_value: 90 })
    } as any]
});
assert.equal(mongooseLikeDeposit.isSensorActive("HC-SR04"), true);

// Ventana de proximidad y protección de extremos (Opción B) con reglas [18, 85, 95].
assert.equal(evaluateRuleTransition(20, "HC-SR04", { condition: "eq", value: 85 }, false, "HVU", "%", 86, getOuterExtreme(1, 3)).shouldNotify, false);
const nearCross = evaluateRuleTransition(84, "HC-SR04", { condition: "eq", value: 85 }, false, "HVU", "%", 86, getOuterExtreme(1, 3));
assert.equal(nearCross.shouldNotify, true);
assert.equal(nearCross.message, "HVU alcanzó 85 % (actual: 84 %)");
const lowJump = evaluateRuleTransition(12, "HC-SR04", { condition: "eq", value: 18 }, false, "HVU", "%", 86, getOuterExtreme(0, 3));
assert.equal(lowJump.shouldNotify, true);
assert.equal(lowJump.message, "HVU alcanzó 18 % (actual: 12 %)");
const turbJump = evaluateRuleTransition(3000, "TS300B", { condition: "eq", value: 100 }, false, "HVU", "NTU", 0, getOuterExtreme(1, 2));
assert.equal(turbJump.shouldNotify, true);
assert.equal(turbJump.message, "HVU alcanzó 100 NTU (actual: 3000 NTU)");

console.log("test-alerts: OK");
