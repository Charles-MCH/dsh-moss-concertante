package com.mossconcertante.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/** Deep-green / mint Material3 palette for the MOSS Concertante remote call client. */
private val MossDarkColors = darkColorScheme(
    primary = Color(0xFF7ADFA0),
    onPrimary = Color(0xFF052014),
    primaryContainer = Color(0xFF1B4A34),
    onPrimaryContainer = Color(0xFFB8F5CE),
    secondary = Color(0xFF9CCBFF),
    onSecondary = Color(0xFF052033),
    secondaryContainer = Color(0xFF17384F),
    onSecondaryContainer = Color(0xFFCFE7FF),
    tertiary = Color(0xFFFFD27A),
    onTertiary = Color(0xFF2B1D00),
    tertiaryContainer = Color(0xFF443200),
    onTertiaryContainer = Color(0xFFFFE2A6),
    background = Color(0xFF0B1410),
    onBackground = Color(0xFFE3EFE7),
    surface = Color(0xFF0F1B15),
    onSurface = Color(0xFFE3EFE7),
    surfaceVariant = Color(0xFF182A20),
    onSurfaceVariant = Color(0xFFB6C9BC),
    surfaceContainer = Color(0xFF13221A),
    surfaceContainerHigh = Color(0xFF1A2E22),
    surfaceContainerHighest = Color(0xFF21382A),
    outline = Color(0xFF5A7061),
    outlineVariant = Color(0xFF31483A),
    error = Color(0xFFFFB4AB),
    onError = Color(0xFF690005),
    errorContainer = Color(0xFF5A1C18),
    onErrorContainer = Color(0xFFFFDAD6),
    inverseSurface = Color(0xFFE3EFE7),
    inverseOnSurface = Color(0xFF1B2A21),
    inversePrimary = Color(0xFF146B45),
    scrim = Color(0xFF000000),
)

private val MossTypography = Typography(
    headlineSmall = TextStyle(fontSize = 24.sp, lineHeight = 30.sp, fontWeight = FontWeight.SemiBold),
    titleLarge = TextStyle(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold),
    titleMedium = TextStyle(fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold),
    titleSmall = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold),
    bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = 24.sp),
    bodyMedium = TextStyle(fontSize = 14.sp, lineHeight = 20.sp),
    bodySmall = TextStyle(fontSize = 12.sp, lineHeight = 17.sp),
    labelLarge = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium),
    labelMedium = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium),
    labelSmall = TextStyle(fontSize = 11.sp, lineHeight = 14.sp, fontWeight = FontWeight.Medium),
)

@Composable
fun MossTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = MossDarkColors,
        typography = MossTypography,
        content = content,
    )
}
