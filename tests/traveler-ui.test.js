const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../frontend/src/admin/admin.js'), 'utf8');
function setup() {
    const nodes = new Map();
    function node(id) {
        if (!nodes.has(id)) {
            const classes = new Set();
            nodes.set(id, { value: '', textContent: '', disabled: false, className: '', style: {},
                classList: {
                    add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
                    toggle(c, force) { const on = force === undefined ? !classes.has(c) : force; if (on) classes.add(c); else classes.delete(c); return on; }
                }, parentElement: { classList: { toggle() {} } } });
        }
        return nodes.get(id);
    }
    let payload;
    const context = vm.createContext({ document: { getElementById: node }, API_BASE: '/api', myToken: 'admin-test',
        fetch: async (_, options) => { payload = JSON.parse(options.body); return { ok: false }; }
    });
    vm.runInContext(source, context);
    node('edit-user-key').value = 'test-account';
    node('edit-user-first').value = 'Taylor';
    node('edit-user-home').value = 'JFK';
    return { node, context, payload: () => payload };
}
test('changing Traveler to Pilot sends a pilot role and parser', async () => {
    const ui = setup();
    ui.node('edit-user-role').value = 'traveler';
    ui.node('edit-user-airline-sel').value = 'DAL';
    vm.runInContext("_setAccountType('traveler'); _setAccountType('pilot');", ui.context);
    await vm.runInContext('saveUser()', ui.context);
    assert.equal(ui.payload().role, '');
    assert.equal(ui.payload().parserType, 'ics_delta_micrew');
});
test('switching back to Pilot restores its calendar-link settings', () => {
    const ui = setup();
    ui.node('edit-user-airline-sel').value = 'DAL';
    vm.runInContext("_setAccountType('pilot'); _setAccountType('traveler');", ui.context);
    assert.equal(ui.node('edit-user-ics-row').classList.contains('hidden'), true);
    vm.runInContext("_setAccountType('pilot');", ui.context);
    assert.equal(ui.node('edit-user-ics-row').classList.contains('hidden'), false);
    vm.runInContext("_setAccountType('viewer'); _setAccountType('pilot');", ui.context);
    assert.equal(ui.node('edit-user-ics-row').classList.contains('hidden'), false);
});
test('switching back to Pilot restores NetJets and dated base changes', () => {
    const ui = setup();
    ui.node('edit-user-airline-sel').value = 'EJA';
    ui.node('edit-user-base').value = 'BOS';
    vm.runInContext("_editUserOriginalBase = 'JFK'; _setAccountType('pilot'); _setAccountType('traveler');", ui.context);
    assert.equal(ui.node('edit-user-netjets-section').classList.contains('hidden'), true);
    assert.equal(ui.node('edit-user-base-effective-row').classList.contains('hidden'), true);
    vm.runInContext("_setAccountType('pilot');", ui.context);
    assert.equal(ui.node('edit-user-netjets-section').classList.contains('hidden'), false);
    assert.equal(ui.node('edit-user-base-effective-row').classList.contains('hidden'), false);
});

function flightForm(viewing, recipient) {
    const ui = setup();
    Object.assign(ui.context, { myPilot: null, currentPilot: viewing, PILOT_ROLES: { traveler: 'traveler', pilot: 'Pilot' } });
    ui.node('add-pilot').value = recipient;
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../frontend/src/modals/add-flight.js'), 'utf8'), ui.context);
    return ui;
}
test('admin flight categories follow recipient when switching between Pilot and Traveler', () => {
    const ui = flightForm('traveler', 'pilot');
    vm.runInContext("setAddFlightType('work');", ui.context);
    assert.equal(vm.runInContext('_addFlightType', ui.context), 'work');
    assert.equal(ui.node('ftype-work').classList.contains('hidden'), false);
    const template = fs.readFileSync(path.join(__dirname, '../frontend/app.template.html'), 'utf8');
    const changeHandler = template.match(/<select id="add-pilot"[^>]*onchange="([^"]+)"/)[1];
    ui.node('add-pilot').value = 'traveler';
    vm.runInContext(changeHandler, ui.context);
    assert.equal(vm.runInContext('_addFlightType', ui.context), 'personal');
    assert.equal(ui.node('ftype-work').classList.contains('hidden'), true);
    ui.node('add-pilot').value = 'pilot';
    vm.runInContext(changeHandler, ui.context);
    assert.equal(ui.node('ftype-work').classList.contains('hidden'), false);
    vm.runInContext("setAddFlightType('work');", ui.context);
    assert.equal(vm.runInContext('_addFlightType', ui.context), 'work');
});
test('admin adding for Traveler while viewing Pilot is restricted to personal flights', () => {
    const ui = flightForm('pilot', 'traveler');
    vm.runInContext("setAddFlightType('work');", ui.context);
    assert.equal(vm.runInContext('_addFlightType', ui.context), 'personal');
    assert.equal(ui.node('ftype-work').classList.contains('hidden'), true);
});
