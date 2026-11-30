package vip.mate.system.controller;

import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import vip.mate.common.result.R;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.util.Arrays;

@Slf4j
@RestController
@RequestMapping("/api/v1/settings/branding")
public class BrandingController {
    private static final int MAX_LOGO_BYTES = 8 * 1024 * 1024;
    private static final byte[] PNG_HEADER = {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10};
    private final String name;
    private final byte[] logo;

    public BrandingController(@Value("${BRAND_NAME:}") String name,
                              @Value("${BRAND_LOGO_FILE:}") String logoFile) {
        this.name = name.isBlank() ? "MateClaw" : name.strip();
        this.logo = readLogo(logoFile);
    }

    public record Branding(String name, String logoUrl) {}

    @GetMapping
    public R<Branding> branding() {
        return R.ok(new Branding(name, logo == null ? null : "/api/v1/settings/branding/logo.png"));
    }

    @GetMapping(value = "/logo.png", produces = MediaType.IMAGE_PNG_VALUE)
    public ResponseEntity<byte[]> logo() {
        return logo == null ? ResponseEntity.notFound().build()
                : ResponseEntity.ok().contentType(MediaType.IMAGE_PNG).body(logo);
    }

    private static byte[] readLogo(String logoFile) {
        if (logoFile.isBlank()) return null;
        try {
            Path path = Path.of(logoFile);
            if (Files.isRegularFile(path)) {
                try (var input = Files.newInputStream(path)) {
                    byte[] bytes = input.readNBytes(MAX_LOGO_BYTES + 1);
                    if (bytes.length > PNG_HEADER.length && bytes.length <= MAX_LOGO_BYTES
                            && Arrays.equals(bytes, 0, PNG_HEADER.length, PNG_HEADER, 0, PNG_HEADER.length)) {
                        return bytes;
                    }
                }
            }
        } catch (IOException | InvalidPathException e) {
            log.warn("Could not read BRAND_LOGO_FILE ({})", e.getClass().getSimpleName());
            return null;
        }
        log.warn("BRAND_LOGO_FILE must be a readable PNG of at most 8 MiB; using the default logo");
        return null;
    }
}
