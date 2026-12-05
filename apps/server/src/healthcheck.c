#define _POSIX_C_SOURCE 200809L

#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>

int main(void)
{
    const char *port_setting = getenv("PORT");
    if (port_setting == NULL || *port_setting == '\0') {
        port_setting = "4100";
    }

    char *end;
    long port = strtol(port_setting, &end, 10);
    if (*end != '\0' || port < 1 || port > 65535) {
        fputs("Invalid PORT for Kantora healthcheck\n", stderr);
        return EXIT_FAILURE;
    }

    /* Match the Docker healthcheck timeout. */
    alarm(5);
    int socket_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (socket_fd < 0) {
        perror("Kantora healthcheck socket");
        return EXIT_FAILURE;
    }

    struct sockaddr_in address = {
        .sin_family = AF_INET,
        .sin_port = htons((unsigned short)port),
        .sin_addr.s_addr = inet_addr("127.0.0.1"),
    };
    if (connect(socket_fd, (const struct sockaddr *)&address, sizeof(address)) < 0) {
        perror("Kantora healthcheck connect");
        close(socket_fd);
        return EXIT_FAILURE;
    }

    FILE *connection = fdopen(socket_fd, "r+");
    if (connection == NULL) {
        perror("Kantora healthcheck stream");
        close(socket_fd);
        return EXIT_FAILURE;
    }

    char status_line[128];
    unsigned int status;
    char separator;
    int healthy =
        fprintf(connection, "HEAD /health HTTP/1.1\r\nHost: 127.0.0.1:%ld\r\nConnection: close\r\n\r\n", port) >= 0 &&
        fflush(connection) == 0 &&
        fgets(status_line, sizeof(status_line), connection) != NULL &&
        sscanf(status_line, "HTTP/%*u.%*u %3u%c", &status, &separator) == 2 &&
        (separator == ' ' || separator == '\r') &&
        status >= 200 && status < 300;
    fclose(connection);

    if (!healthy) {
        fputs("Kantora /health did not return HTTP 2xx\n", stderr);
    }
    return healthy ? EXIT_SUCCESS : EXIT_FAILURE;
}
