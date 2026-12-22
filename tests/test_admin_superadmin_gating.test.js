const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('Super Admin feature gating bypass in admin.js', () => {
    const adminJs = fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.js'), 'utf-8');

    // 1. Verify hasAdminEntitlement starts with isSuperAdmin check
    assert.match(
        adminJs,
        /function hasAdminEntitlement\s*\([^)]*\)\s*\{\s*if\s*\(isSuperAdmin\(\)\)\s*return true;/s,
        'hasAdminEntitlement must immediately return true if isSuperAdmin()'
    );

    // 2. Verify renderPlanUpgradeView bypasses if isSuperAdmin()
    assert.match(
        adminJs,
        /function renderPlanUpgradeView\s*\([^)]*\)\s*\{\s*if\s*\(!container\s*\|\|\s*isSuperAdmin\(\)\)\s*return;/s,
        'renderPlanUpgradeView must return immediately if isSuperAdmin()'
    );

    // 3. Verify updateNavBadge bypasses if isSuperAdmin()
    assert.match(
        adminJs,
        /if\s*\(isEntitled\s*\|\|\s*isSuperAdmin\(\)\)\s*\{\s*if\s*\(existingBadge\)\s*existingBadge\.remove\(\);/s,
        'updateNavBadge must remove badge and restore content if isSuperAdmin()'
    );

    // 4. Verify applyAdminFeatureGating removes all badges for super_admin
    assert.match(
        adminJs,
        /function applyAdminFeatureGating\s*\(\)\s*\{\s*if\s*\(isSuperAdmin\(\)\)\s*\{\s*document\.querySelectorAll\("\.plan-gate-badge"\)\.forEach/s,
        'applyAdminFeatureGating must clean up any plan badges if isSuperAdmin()'
    );
});
