package com.mossconcertante.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.mossconcertante.R
import com.mossconcertante.audio.MicSelectionCodec
import com.mossconcertante.audio.MicSelectionPolicy
import com.mossconcertante.audio.MicUiSnapshot
import com.mossconcertante.call.CallUiState

/**
 * Microphone picker used in the connection settings (setup screen + settings dialog) and
 * reachable during a call through the settings dialog: selecting an entry persists it via
 * MicRouteManager and, while a call is live, immediately rebuilds AudioRecord on the new
 * input device. Colors come from the MossTheme Material3 scheme (dark / light tokens), so
 * the section follows the current palette; only standard Material3 controls are used.
 *
 * [state] supplies live-call diagnostics (actual device from AudioRecord.getRoutedDevice,
 * expected device, route label, fallback notice). [mic] is the pre-call / process-wide
 * snapshot (persisted selection, selectable devices, permission gate).
 */
@Composable
fun MicSelector(
    state: CallUiState,
    mic: MicUiSnapshot,
    onSelect: (String) -> Unit,
    onPermissionResult: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val cs = MaterialTheme.colorScheme
    val context = LocalContext.current
    var expanded by remember { mutableStateOf(false) }
    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { _ ->
        // MicRouteManager re-reads checkSelfPermission(), so a denial simply keeps the
        // Bluetooth inputs hidden with the permission hint below.
        onPermissionResult()
    }
    val selection = mic.selection
    val selectedLabel = if (MicSelectionCodec.isAuto(selection)) {
        stringResource(R.string.mic_auto)
    } else {
        mic.savedDeviceLabel ?: stringResource(R.string.mic_saved_unavailable)
    }
    val actualName = state.micActualName.ifBlank { state.micExpectedName }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                stringResource(R.string.mic_title),
                style = MaterialTheme.typography.titleSmall,
                modifier = Modifier.weight(1f),
            )
            if (state.running && actualName.isNotBlank()) {
                Text(
                    "${stringResource(R.string.mic_actual_prefix)}：$actualName",
                    style = MaterialTheme.typography.labelMedium,
                    color = cs.primary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Box(Modifier.fillMaxWidth()) {
            OutlinedButton(
                onClick = { expanded = true },
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    selectedLabel,
                    modifier = Modifier.weight(1f),
                    textAlign = TextAlign.Start,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Icon(Icons.Filled.ArrowDropDown, contentDescription = null)
            }
            DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                val autoSelected = MicSelectionCodec.isAuto(selection)
                DropdownMenuItem(
                    text = {
                        Text(
                            stringResource(R.string.mic_auto),
                            fontWeight = if (autoSelected) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (autoSelected) cs.primary else cs.onSurface,
                        )
                    },
                    onClick = {
                        expanded = false
                        onSelect(MicSelectionCodec.AUTO)
                    },
                )
                mic.devices.forEach { device ->
                    val selected = device.key == selection
                    DropdownMenuItem(
                        text = {
                            Text(
                                device.displayName,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (selected) cs.primary else cs.onSurface,
                            )
                        },
                        onClick = {
                            expanded = false
                            onSelect(device.key)
                        },
                    )
                }
            }
        }
        if (state.running) {
            Text(
                "实际输入：" + state.micActualName.ifBlank { stringResource(R.string.mic_actual_unknown) } +
                    if (state.micRoute.isNotBlank()) " · ${state.micRoute}" else "",
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSurfaceVariant,
            )
        } else {
            Text(
                stringResource(R.string.mic_switch_hint),
                style = MaterialTheme.typography.bodySmall,
                color = cs.onSurfaceVariant,
            )
        }
        val policyNotice = (if (state.running) state.micNotice else null) ?: mic.notice
        val notice = if (!mic.bluetoothAllowed && policyNotice == MicSelectionPolicy.NOTICE_BLUETOOTH_PERMISSION) {
            null
        } else {
            policyNotice
        }
        if (!notice.isNullOrBlank()) {
            Text(notice, style = MaterialTheme.typography.bodySmall, color = cs.tertiary)
        }
        if (!mic.bluetoothAllowed) {
            Text(
                stringResource(R.string.mic_bluetooth_permission_missing),
                style = MaterialTheme.typography.bodySmall,
                color = cs.tertiary,
            )
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val granted = ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.BLUETOOTH_CONNECT,
                ) == PackageManager.PERMISSION_GRANTED
                if (!granted) {
                    TextButton(onClick = {
                        permissionLauncher.launch(Manifest.permission.BLUETOOTH_CONNECT)
                    }) {
                        Text(stringResource(R.string.mic_grant_bluetooth))
                    }
                }
            }
        }
    }
}
